/** @jsxImportSource @opentui/react */
/**
 * Proves the fullscreen interface is actually wired to the live store, rather
 * than only to the sample fixture. Writes go in through the same store methods
 * the presentation service uses, and the assertions read the rendered frame.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import type { ChatApprovalMode } from "@jazz/core/types/config";
import { shouldAutoApprove } from "@jazz/core/types/tools";
import { RGBA } from "@opentui/core";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import chalk from "chalk";
import { Effect } from "effect";
import { policyForChatMode } from "@/cli/chat/approval-mode";
import { createAccumulator, reduceEvent } from "@/cli/presentation/activity-reducer";
import { InkPresentationService } from "@/cli/presentation/ink-presentation-service";
import { InkTerminalService } from "@jazz/cli/terminal";
import packageJson from "../../../../../package.json";
import { partialFake } from "../../test-support/partial-fake";
import { getGlyphs } from "../glyphs";
import { hydrateTranscriptFromHistory } from "../hydrate-transcript";
import { markdownToAnsi } from "../markdown/ansi";
import { HOME_COMMANDS } from "../models/home-view";
import { store, type ActiveHome } from "../store";
import { applyTheme, THEME } from "../theme";
import { pickThemeInteractively } from "../theme-picker-prompt";
import {
  APPROVAL_ARM_MS,
  flushPendingTerminalKeys,
  FullscreenBridge,
  keyedPromptHints,
} from "./bridge";
import { frameWhen, renderForTest, updateForTest } from "./test-helpers";
import { LIVE_ZONE_MAX_ROWS, MIN_HEIGHT, MIN_WIDTH } from "./types";

/**
 * Paints the frame after a simulated key.
 *
 * `renderForTest` already committed the keypress: its input helpers run inside React's
 * `act()` and resolve a lone Escape without the parser's real-time wait. What is left is the
 * renderer's own paint, which `flush()` drains.
 */
async function settleKeypress(flush: () => Promise<void>): Promise<void> {
  await flush();
}

const WIDTH = 100;
const HEIGHT = 24;

function terminalProducer(): InkTerminalService {
  return Object.create(InkTerminalService.prototype) as InkTerminalService;
}

function presentationProducer(): InkPresentationService {
  return new InkPresentationService(
    {
      showReasoning: true,
      showToolExecution: true,
      mode: "rendered",
      colorProfile: "full",
    },
    null,
  );
}

/**
 * Mounts the bridge, then feeds the store, then captures.
 *
 * Writes go through the store slices, so a late-mounted bridge still hydrates
 * from getSnapshot. Feeding after mount matches production, where the bridge
 * stays subscribed for the life of the process.
 */
async function frame(feed: () => void = () => undefined): Promise<string> {
  const { renderer, renderOnce, flush, captureCharFrame } = await renderForTest(
    <FullscreenBridge />,
    {
      width: WIDTH,
      height: HEIGHT,
    },
  );
  await renderOnce();
  // Store-driven updates dispatch from outside React; committing them in one act() scope
  // means the frame reflects every write before it is painted.
  updateForTest(() => {
    feed();
    store.flushOutputBatchNow();
  });
  await flush();
  const text = captureCharFrame();
  renderer.destroy();
  return text;
}

function resetStoreSlices(): void {
  store.clearOutputs();
  store.setActivity({ phase: "idle" });
  store.resetRunStats({});
  store.setPrompt(null);
  store.setApprovalRequest(null);
  store.setActiveMenu(null);
  store.setChatBusy(false);
  store.setWorkingDirectory(null);
  store.setCurrentConversation(null);
  store.clearQueue();
  store.clearInputHistory();
  store.setModeIsYolo(false);
  store.clearModeToast();
  store.collapseAllEphemeral();
  store.setInterruptHandler(null);
  store.closeCommandPanel();
  store.registerImmediateCommandRunner(null);
}

/** Margin past the arming delay, so the timer that arms the card has certainly fired. */
const ARMING_MARGIN_MS = 50;

/**
 * Wait until an approval card accepts enter. The accept control is drawn from the start
 * (dimmed while inert), so arming is waited for by time rather than by frame text.
 */
async function afterArming(flush: () => Promise<void>): Promise<void> {
  await Bun.sleep(APPROVAL_ARM_MS + ARMING_MARGIN_MS);
  await flush();
}

describe("fullscreen bridge", () => {
  const originalChalkLevel = chalk.level;

  // Production has truecolor; `bun test` defaults chalk to level 0, which emits
  // no escape codes at all. Every string the presentation service styles
  // therefore arrives clean in a test and styled in the real app — which is how
  // ANSI escapes leaking into the transcript went unnoticed while producing
  // visibly mangled text on screen. Forcing the level here makes these tests
  // see what a user sees.
  beforeAll(() => {
    chalk.level = 3;
  });
  afterAll(() => {
    chalk.level = originalChalkLevel;
  });

  beforeEach(() => {
    resetStoreSlices();
  });

  it("renders a frame at the terminal size before anything has happened", async () => {
    const text = await frame();
    const rows = text.split("\n").filter((row) => row.length > 0);
    expect(rows).toHaveLength(HEIGHT);
    for (const row of rows) {
      expect([...row]).toHaveLength(WIDTH);
    }
  });

  it("puts the active agent, model and context meter in the header from run stats", async () => {
    const text = await frame(() => {
      store.resetRunStats({
        agentName: "chatgpt-sol",
        model: "claude-opus-5",
        tokensInContext: 82_100,
        maxContextTokens: 200_000,
        promptTokens: 20_000,
        completionTokens: 40_000,
        costUSD: 0.042,
      });
    });
    expect(text.split("\n")[0]).toContain("jazz  chatgpt-sol  claude-opus-5");
    // 82.1k of 200k is 41%.
    expect(text).toContain("41%");
    expect(text).toContain(`20k in ${getGlyphs().bullet} 40k out ${getGlyphs().bullet} $0.04`);
  });

  it("updates the header when switching between agents using the same model", async () => {
    store.resetRunStats({ agentName: "first-agent", model: "gpt-6-sol" });
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    try {
      await rendered.renderOnce();
      expect(rendered.captureCharFrame().split("\n")[0]).toContain("first-agent");
      updateForTest(() => store.updateRunStats({ agentName: "second-agent" }));
      await rendered.flush();
      const row = rendered.captureCharFrame().split("\n")[0];
      expect(row).toContain("second-agent");
      expect(row).not.toContain("first-agent");
      expect(row).toContain("gpt-6-sol");
    } finally {
      rendered.renderer.destroy();
    }
  });

  it("names the reasoning effort beside the model in the composer", async () => {
    const text = await frame(() => {
      store.resetRunStats({ model: "gpt-6-sol", reasoning: "medium" });
    });
    expect(text).toContain(`gpt-6-sol ${getGlyphs().bullet} medium`);
  });

  it("shows the model alone when the conversation does not reason", async () => {
    const text = await frame(() => {
      store.resetRunStats({ model: "gpt-6-sol" });
    });
    expect(text).toContain("gpt-6-sol");
    expect(text).not.toContain(`gpt-6-sol ${getGlyphs().bullet}`);
  });

  it("shows the resolved local endpoint beside a conversation model", async () => {
    const text = await frame(() => {
      store.setWorkingDirectory("/repo");
      store.resetRunStats({
        provider: "vllm",
        model: "qwen3",
        localModelHosts: { vllm: "gpu.example:8000" },
      });
    });
    expect(text).toContain(`qwen3 ${getGlyphs().bullet} gpu.example:8000`);
  });

  it("hydrates the working directory into the header without crowding the mark", async () => {
    store.setWorkingDirectory("/tmp/音楽/👨‍👩‍👧‍👦-e\u0301");
    const text = await frame();
    expect(text).toContain("jazz");
    expect(text).not.toContain(`v${packageJson.version}`);
    expect(text).toContain("/tmp/音楽/👨‍👩‍👧‍👦-e\u0301");
  });

  it("hydrates a resumed conversation into the visible transcript", async () => {
    const text = await frame(() => {
      hydrateTranscriptFromHistory(
        [
          { role: "system", content: "You are a helpful agent." },
          {
            role: "system",
            content: "Resuming conversation from 8/22/2026, 2:00:00 PM: Standup notes",
          },
          { role: "user", content: "Summarize yesterday's standup" },
          { role: "assistant", content: "The team shipped the resume fix." },
          { role: "tool", content: '{"ok":true}', tool_call_id: "call-1" },
        ],
        "test-main",
      );
    });
    expect(text).toContain("Summarize yesterday's standup");
    expect(text).toContain("The team shipped the resume fix.");
    expect(text).not.toContain("You are a helpful agent.");
    expect(text).not.toContain("Resuming conversation from");
    expect(text).not.toContain('{"ok":true}');
  });

  it("keeps a restored transcript when the next user turn is printed", async () => {
    const text = await frame(() => {
      hydrateTranscriptFromHistory(
        [
          { role: "user", content: "prior question" },
          { role: "assistant", content: "prior answer" },
        ],
        "test-main",
      );
      store.printOutput({ type: "user", message: "follow up", timestamp: new Date() });
    });
    expect(text).toContain("prior question");
    expect(text).toContain("prior answer");
    expect(text).toContain("follow up");
  });

  it("shows a user turn and an agent reply as separate blocks", async () => {
    const text = await frame(() => {
      store.printOutput({ type: "user", message: "what did I miss", timestamp: new Date() });
      store.printOutput({
        type: "streamContent",
        message: "Four things need you",
        timestamp: new Date(),
      });
    });
    expect(text).toContain("what did I miss");
    expect(text).toContain("Four things need you");
  });

  it("joins consecutive stream chunks into one turn rather than one block each", async () => {
    // The model emits prose in chunks. A block per chunk would make the
    // transcript unscrollable and the markdown unparseable.
    const text = await frame(() => {
      store.appendStream("response", "Half a ");
      store.appendStream("response", "sentence.");
    });
    expect(text).toContain("Half a sentence.");
  });

  it("surfaces an error as a notice rather than dropping it", async () => {
    const text = await frame(() => {
      store.printOutput({ type: "error", message: "token expired", timestamp: new Date() });
    });
    expect(text).toContain("token expired");
  });

  it("shows running tools in the live zone with their elapsed time", async () => {
    const text = await frame(() => {
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          { toolCallId: "1", toolName: "gmail", startedAt: Date.now() - 4_000 },
          { toolCallId: "2", toolName: "web", startedAt: Date.now() - 11_000 },
        ],
      });
    });
    expect(text).toContain("gmail");
    expect(text).toContain("web");
  });

  it("expands the folded command on screen, not a subagent call the live zone leaves out", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    updateForTest(() => {
      store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          {
            toolCallId: "subagent",
            toolName: "spawn_subagent",
            startedAt: Date.now(),
            argsPreview: "research\nHIDDEN_SUBAGENT_BRIEF",
          },
          {
            toolCallId: "command",
            toolName: "execute_command",
            startedAt: Date.now(),
            argsPreview: "python3 <<'EOF'\nprint('VISIBLE_SCRIPT_BODY')\nEOF",
          },
        ],
      });
    });
    await flush();
    const before = captureCharFrame();

    mockInput.pressKey("o", { ctrl: true });
    await settleKeypress(flush);
    updateForTest(() => store.flushOutputBatchNow());
    await flush();
    const after = captureCharFrame();
    renderer.destroy();
    store.setActivity({ phase: "idle" });
    store.setPrompt(null);

    expect(before).toContain("ctrl+o for 2 more lines");
    expect(after).toContain("VISIBLE_SCRIPT_BODY");
    expect(after).not.toContain("HIDDEN_SUBAGENT_BRIEF");
    expect(after).not.toContain("ctrl+o for 2 more lines");
  });

  it("leaves a folded command collapsed into the overflow row alone", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    updateForTest(() => {
      store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          ...Array.from({ length: LIVE_ZONE_MAX_ROWS }, (_, index) => ({
            toolCallId: `read-${String(index)}`,
            toolName: "read_file",
            startedAt: Date.now(),
            argsPreview: `notes-${String(index)}.md`,
          })),
          {
            toolCallId: "command",
            toolName: "execute_command",
            startedAt: Date.now(),
            argsPreview: "python3 <<'EOF'\nprint('OVERFLOWED_SCRIPT_BODY')\nEOF",
          },
        ],
      });
    });
    await flush();
    const before = captureCharFrame();

    mockInput.pressKey("o", { ctrl: true });
    await settleKeypress(flush);
    updateForTest(() => store.flushOutputBatchNow());
    await flush();
    const after = captureCharFrame();
    renderer.destroy();
    store.setActivity({ phase: "idle" });
    store.setPrompt(null);

    expect(before).toContain("more");
    expect(before).not.toContain("ctrl+o for");
    expect(after).not.toContain("OVERFLOWED_SCRIPT_BODY");
  });

  describe("ctrl+b hint on the running tool row", () => {
    const runningFrame = (
      tools: ReadonlyArray<{ toolName: string; ageMs: number; classifying?: boolean }>,
      withHandler: boolean,
    ): Promise<string> =>
      frame(() => {
        if (withHandler) {
          store.setBackgroundHandler(() => {});
        }
        store.setActivity({
          phase: "tool-execution",
          agentName: "jazz",
          tools: tools.map((entry, index) => ({
            toolCallId: String(index),
            toolName: entry.toolName,
            startedAt: Date.now() - entry.ageMs,
            ...(entry.classifying === true ? { classifying: true } : {}),
          })),
        });
      }).finally(() => {
        if (withHandler) {
          store.setBackgroundHandler(null);
        }
      });

    it("offers ctrl+b once a call has run past the delay", async () => {
      const text = await runningFrame([{ toolName: "execute_command", ageMs: 4_000 }], true);
      expect(text).toContain("ctrl+b to background");
    });

    it("waits out the delay before offering it", async () => {
      const text = await runningFrame([{ toolName: "execute_command", ageMs: 1_000 }], true);
      expect(text).not.toContain("ctrl+b");
    });

    it("offers nothing when the run cannot background calls", async () => {
      const text = await runningFrame([{ toolName: "execute_command", ageMs: 4_000 }], false);
      expect(text).not.toContain("ctrl+b");
    });

    it("offers nothing while the call is still being risk-classified", async () => {
      const text = await runningFrame(
        [{ toolName: "execute_command", ageMs: 4_000, classifying: true }],
        true,
      );
      expect(text).not.toContain("ctrl+b");
    });

    it("shows one hint for the whole batch when several calls run", async () => {
      const text = await runningFrame(
        [
          { toolName: "execute_command", ageMs: 4_000 },
          { toolName: "web_search", ageMs: 4_000 },
        ],
        true,
      );
      expect(text.match(/ctrl\+b to background all/g)?.length).toBe(1);
    });
  });

  it("shows a running subagent once, in the list below the input", async () => {
    const text = await frame(() => {
      store.openEphemeral("subagent", "grouping explorer", 12, {
        task: "Group the open threads",
        acceptsMessages: true,
      });
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          {
            toolCallId: "1",
            toolName: "spawn_subagent",
            argsPreview: "grouping explorer",
            startedAt: Date.now(),
          },
          { toolCallId: "2", toolName: "map_subagents", startedAt: Date.now() },
          { toolCallId: "3", toolName: "gmail_search", startedAt: Date.now() },
        ],
      });
    });
    const rows = text.split("\n");
    const listHeaderRow = rows.findIndex((row) => row.includes("1 subagent running"));
    const labelRows = rows.flatMap((row, index) =>
      row.includes("grouping explorer") ? [index] : [],
    );
    expect(listHeaderRow).toBeGreaterThanOrEqual(0);
    expect(labelRows).toEqual([listHeaderRow + 1]);
    expect(text).not.toContain("map subagents");
    expect(text).toContain("gmail");
  });

  it("derives a meaningful tool operation and current plan step", async () => {
    const text = await frame(() => {
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [{ toolCallId: "1", toolName: "gmail_search", startedAt: Date.now() }],
        todoSnapshot: [
          { content: "Inspect inbox", status: "completed" },
          { content: "Rank urgent threads", status: "in_progress" },
          { content: "Draft replies", status: "pending" },
        ],
      });
    });
    expect(text).toContain("gmail");
    expect(text).toContain("search");
    expect(text).toContain("1 of 3");
    expect(text).toContain("Rank urgent threads");
    expect(text).toContain("Draft replies");
  });

  it("shrinks the live band once tools finish instead of leaving it stuck at its peak height", async () => {
    // The band's reservation is a settling high-water mark: it must not only
    // reset to zero once everything is done, it must also settle down to a
    // smaller-but-still-positive height once the todo panel is the only thing
    // left claiming rows. Getting stuck at the peak leaves a block of empty,
    // near-black rows above the checklist that never goes away on its own.
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();

    // Dense, gapless transcript filler: whatever sits directly above the live
    // band should be this filler, not a stray blank row, so a leftover
    // reservation shows up as an unmistakable blank gap instead of hiding
    // behind naturally blank transcript padding.
    store.printOutput({
      type: "streamContent",
      message: "A".repeat(2_000),
      timestamp: new Date(),
    });

    const todoSnapshot = [
      { content: "Inspect inbox", status: "completed" as const },
      { content: "Rank urgent threads", status: "in_progress" as const },
    ];

    updateForTest(() => {
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          { toolCallId: "1", toolName: "gmail", startedAt: Date.now() },
          { toolCallId: "2", toolName: "web", startedAt: Date.now() },
          { toolCallId: "3", toolName: "calendar", startedAt: Date.now() },
        ],
        todoSnapshot,
      });
    });
    await rendered.flush();

    // The tools finish; only the todo panel still needs room.
    store.setActivity({
      phase: "tool-execution",
      agentName: "jazz",
      tools: [],
      todoSnapshot,
    });
    const blankRowsAboveTodoIn = (rows: readonly string[]): number => {
      const todoIndex = rows.findIndex((row) => row.includes("plan"));
      let blankRows = 0;
      for (let index = todoIndex - 1; rows[index]?.trim() === ""; index -= 1) {
        blankRows += 1;
      }
      return blankRows;
    };
    // The band shrinks on a settle timer, so wait for the layout rather than for its delay.
    const settledRows = (
      await frameWhen(rendered, (frame) => blankRowsAboveTodoIn(frame.split("\n")) === 1)
    ).split("\n");
    const settledTodoIndex = settledRows.findIndex((row) => row.includes("plan"));
    expect(settledTodoIndex).toBeGreaterThan(-1);

    // The row directly above the checklist header belongs to the transcript
    // filler once the band has settled down to just what the checklist needs.
    // A stuck-too-tall reservation leaves that row as the band's own blank
    // padding instead.
    // Exactly one blank separator row sits between the transcript and the
    // checklist by design. A stuck-too-tall reservation pads that gap with
    // extra blank rows that never fill back in with transcript or content.
    expect(blankRowsAboveTodoIn(settledRows)).toBe(1);

    rendered.renderer.destroy();
  });

  it("clears a lingering checklist the instant the next run starts, without a stale flash", async () => {
    // The checklist deliberately survives the run that produced it — through
    // streaming, completion, and idle — so it's readable once the response
    // lands. Only a *new* run is allowed to clear it, and it must do so before
    // that render paints, or the old checklist would flash for a frame ahead
    // of the new run's own.
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();

    updateForTest(() => {
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [],
        todoSnapshot: [
          { content: "Inspect inbox", status: "completed" },
          { content: "Rank urgent threads", status: "in_progress" },
        ],
      });
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("1 of 2");

    store.setActivity({ phase: "idle" });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("1 of 2");

    store.setChatBusy(true);
    await rendered.flush();
    expect(rendered.captureCharFrame()).not.toContain("1 of 2");

    rendered.renderer.destroy();
  });

  it("shows the arguments a running tool was called with", async () => {
    const text = await frame(() => {
      store.setActivity({
        phase: "tool-execution",
        agentName: "jazz",
        tools: [
          {
            toolCallId: "1",
            toolName: "view_memory",
            startedAt: Date.now(),
            argsPreview: "path: /",
          },
        ],
      });
    });
    expect(text).toContain("view");
    expect(text).toContain("path: /");
  });

  it("ticks turn elapsed time while a run remains active", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: 130, height: HEIGHT });
    await rendered.renderOnce();
    store.setChatBusy(true);
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("0s");

    expect(await frameWhen(rendered, (frame) => frame.includes("1s"))).toContain("1s");

    store.setChatBusy(false);
    rendered.renderer.destroy();
  });

  it("has nothing in the live zone when the agent is idle", async () => {
    const text = await frame(() => {
      store.setActivity({ phase: "idle" });
      store.printOutput({ type: "user", message: "hello", timestamp: new Date() });
    });
    const rows = text.split("\n").filter((row) => row.length > 0);
    // Still a full frame, and the input is still on the second-to-last row.
    expect(rows).toHaveLength(HEIGHT);
  });
  it("renders a completed tool call as a receipt, not a generic notice", async () => {
    // The reducer pushes a rendered ANSI string for the Ink tree and the same
    // result as structured meta. Reading the meta is what makes a settled tool
    // call read as `gmail  4 flagged of 26` rather than as somebody else's
    // layout pasted into the transcript.
    const text = await frame(() => {
      store.printOutput({
        type: "log",
        message: {
          kind: "tool",
          receipt: {
            app: "gmail",
            summary: "4 flagged of 26",
            status: "ok",
            durationMs: 1_900,
          },
        },
        timestamp: new Date(),
      });
    });
    expect(text).toContain("gmail");
    expect(text).toContain("4 flagged of 26");
    // The string the Ink tree would have shown must not leak through.
    expect(text).not.toContain("ignored-ansi-rendering");
  });

  it("keeps the reason and remedy on a failed tool call", async () => {
    const text = await frame(() => {
      store.printOutput({
        type: "log",
        message: {
          kind: "tool",
          receipt: {
            app: "slack",
            summary: "could not read",
            status: "failed",
            reason: "read-only connection",
          },
        },
        timestamp: new Date(),
      });
    });
    expect(text).toContain("slack");
    expect(text).toContain("read-only connection");
  });
  it("shows connector health in the header once something reports it", async () => {
    // MCP servers are the real connectors jazz has. A failed connection is not
    // fatal — the agent carries on without those tools — so the header is the
    // only place the user would otherwise learn about it.
    const text = await frame(() => {
      store.setConnector("notion", "offline");
      store.setConnector("github", "live");
    });
    expect(text.toLowerCase()).toContain("apps");
  });
  it("types a literal slash and opens history search with Ctrl+F", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();

    mockInput.pressKey("/");
    await settleKeypress(flush);
    const typed = captureCharFrame();

    mockInput.pressKey("f", { ctrl: true });
    await settleKeypress(flush);
    const opened = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);

    expect(typed).toContain("/");
    expect(typed).not.toContain("all conversations");
    expect(typed).not.toContain("this conversation");
    expect(opened).toContain("all conversations");
  });

  /**
   * The regression: while a slash command ran (the composer is not available then) or one of
   * its prompts was open, Shift+Tab was dropped before it reached the mode toggle, so the
   * safe/yolo switch seemed broken during /goal.
   */
  it("toggles the approval mode while a command's prompt is open or a command runs", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setModeIsYolo(false);

    store.setPrompt({
      type: "confirm",
      message: "Start this goal?",
      options: { defaultValue: false },
      resolve: () => undefined,
    });
    await rendered.flush();
    rendered.mockInput.pressKey("TAB", { shift: true });
    await settleKeypress(rendered.flush);
    expect(store.getSessionSnapshot().isYolo).toBe(true);

    store.setPrompt(null);
    await rendered.flush();
    rendered.mockInput.pressKey("TAB", { shift: true });
    await settleKeypress(rendered.flush);
    expect(store.getSessionSnapshot().isYolo).toBe(false);

    rendered.renderer.destroy();
  });

  it("lists slash commands on / and runs the highlighted one with enter", async () => {
    let submitted: string | undefined;
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({
      type: "chat",
      message: "",
      resolve: (value) => {
        submitted = String(value);
      },
    });
    await rendered.flush();

    rendered.mockInput.pressKey("/");
    await settleKeypress(rendered.flush);
    const listed = rendered.captureCharFrame();
    // The list opens at its head, with the first entry highlighted, rather than
    // wrapped so the tail of the list sits above the selection.
    expect(listed).toContain(`${getGlyphs().bandBar} /agents`);
    expect(listed).not.toContain("/workflows");

    rendered.mockInput.pressKey("h");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("/help");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    store.setPrompt(null);

    expect(submitted).toBe("/help");
  });

  it("wraps the slash-command list from the last item back to the first", async () => {
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("/");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("/agents");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("/workflows");

    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    const back = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(back).toContain("/agents");
  });

  it("types search from the real sequence and toggles scope with Tab", async () => {
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("f", { ctrl: true });
    await settleKeypress(rendered.flush);
    await typeInto(rendered.mockInput, rendered.flush, "Hello There");
    expect(rendered.captureCharFrame()).toContain("Hello There");

    rendered.mockInput.pressKey("TAB");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("this conversation");

    rendered.renderer.destroy();
    store.setPrompt(null);
  });

  it("recalls sent messages with up from an empty composer", async () => {
    store.pushInputHistory("earlier turn");
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("earlier turn");
  });

  it("walks sent messages from newest to oldest with up, then back to the draft with down", async () => {
    store.clearInputHistory();
    store.pushInputHistory("oldest turn");
    store.pushInputHistory("middle turn");
    store.pushInputHistory("newest turn");
    const rendered = await liveComposer();

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("newest turn");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("middle turn");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("oldest turn");

    // Down walks back up through the entries toward the newest.
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("middle turn");
    expect(rendered.captureCharFrame()).not.toContain("oldest turn");

    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("newest turn");
    expect(rendered.captureCharFrame()).not.toContain("middle turn");

    // A further down clears the recall and leaves the composer empty.
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    const cleared = rendered.captureCharFrame();

    rendered.renderer.destroy();
    store.setPrompt(null);
    store.clearInputHistory();
    expect(cleared).not.toContain("newest turn");
    expect(cleared).not.toContain("middle turn");
    expect(cleared).not.toContain("oldest turn");
  });

  it("recalls sent messages with up while a busy turn runs and the queue is empty", async () => {
    store.clearInputHistory();
    store.pushInputHistory("earlier turn");
    store.pushInputHistory("newest turn");
    const rendered = await liveComposer();
    updateForTest(() => {
      store.setChatBusy(true);
      store.setPrompt(null);
    });
    await rendered.flush();

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("newest turn");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("earlier turn");

    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("newest turn");

    rendered.renderer.destroy();
    store.setChatBusy(false);
    store.setPrompt(null);
    store.clearInputHistory();
  });

  it("queues, recalls, and clears after the chat prompt is cleared for a busy turn", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await rendered.flush();
    store.setChatBusy(true);
    store.setPrompt(null);
    await rendered.flush();

    await typeInto(rendered.mockInput, rendered.flush, "follow up");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("1 queued");
    expect(rendered.captureCharFrame()).toContain("follow up");
    expect(rendered.captureCharFrame()).toContain("enter to queue");
    expect(store.getMessageQueueSnapshot()).toEqual([{ text: "follow up", lane: "steer" }]);

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("follow up");
    expect(store.getMessageQueueSnapshot()).toEqual([]);

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("x", { ctrl: true });
    await settleKeypress(rendered.flush);
    expect(store.getMessageQueueSnapshot()).toEqual([]);
    expect(rendered.captureCharFrame()).not.toContain("queued");

    rendered.renderer.destroy();
    store.setChatBusy(false);
    store.setPrompt(null);
  });

  it("queues the draft as a follow-up on Tab, held back from the running turn", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setChatBusy(true);
    await rendered.flush();
    store.registerImmediateCommandRunner(() => false);

    await typeInto(rendered.mockInput, rendered.flush, "then summarize");
    rendered.mockInput.pressTab();
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    const steering = store.takeQueuedProse();
    const snapshot = store.getMessageQueueSnapshot();
    rendered.renderer.destroy();
    store.clearQueue();
    store.setChatBusy(false);

    expect(frame).toContain("after this turn");
    expect(steering).toEqual([]);
    expect(snapshot).toEqual([{ text: "then summarize", lane: "followup" }]);
  });

  it("answers a read-only command in a centered panel mid-turn instead of queueing it", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    let interrupted = false;
    store.setInterruptHandler(() => {
      interrupted = true;
    });
    store.setChatBusy(true);
    await rendered.flush();
    const ran: string[] = [];
    store.registerImmediateCommandRunner((text) => {
      if (text !== "/info") {
        return false;
      }
      ran.push(text);
      const panelId = store.beginCommandPanel();
      store.appendCommandPanel(panelId, text, {
        kind: "report",
        report: {
          _tag: "report",
          label: "info",
          rows: [{ kind: "field", key: "model", value: "openai/gpt" }],
        },
      });
      return true;
    });

    await typeInto(rendered.mockInput, rendered.flush, "/info");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    const open = rendered.captureCharFrame();

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    const closed = rendered.captureCharFrame();
    rendered.renderer.destroy();

    expect(ran).toEqual(["/info"]);
    expect(store.getMessageQueueSnapshot()).toEqual([]);
    expect(open).toContain("esc to close");
    expect(open).toContain("openai/gpt");
    const panelRow = open.split("\n").find((row) => row.includes("openai/gpt")) ?? "";
    expect(panelRow.indexOf("info")).toBeGreaterThan(2);
    expect(closed).not.toContain("openai/gpt");
    expect(store.getCommandPanelSnapshot()).toBeNull();
    expect(interrupted).toBe(false);
  });

  it("still queues a command that changes the conversation while a turn runs", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setChatBusy(true);
    await rendered.flush();
    store.registerImmediateCommandRunner(() => false);

    await typeInto(rendered.mockInput, rendered.flush, "/compact now");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();

    expect(store.getMessageQueueSnapshot()).toEqual([{ text: "/compact now", lane: "steer" }]);
  });

  it("keeps the composer enabled after the chat prompt resolves while a queue is shown", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await rendered.flush();
    updateForTest(() => {
      store.setChatBusy(true);
      store.setPrompt(null);
    });
    await rendered.flush();

    await typeInto(rendered.mockInput, rendered.flush, "already waiting");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("1 queued");
    expect(rendered.captureCharFrame()).toContain("enter to queue");

    await typeInto(rendered.mockInput, rendered.flush, "second thought");
    expect(rendered.captureCharFrame()).toContain("second thought");
    expect(rendered.captureCharFrame()).toContain("1 queued");

    rendered.renderer.destroy();
    store.setChatBusy(false);
    store.clearQueue();
    store.setPrompt(null);
  });

  it("toggles safe/yolo mode and warning-colors yolo in the footer", async () => {
    const rendered = await liveComposer();
    expect(rendered.captureCharFrame()).toContain("safe");

    rendered.mockInput.pressKey("TAB", { shift: true });
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("yolo");
    const yoloSpan = rendered
      .captureSpans()
      .lines.flatMap((line) => line.spans)
      .find((span) => span.text.includes("yolo"));
    expect(yoloSpan).toBeDefined();
    const [red, green, blue] = yoloSpan!.fg.toInts();
    const color = `#${[red, green, blue]
      .map((channel) => channel.toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()}`;
    expect(color).toBe(THEME.warning.toUpperCase());

    rendered.renderer.destroy();
    store.setPrompt(null);
    store.setModeIsYolo(false);
  });

  it("moves the painted caret with focus and preserves focus-return typing", async () => {
    const rendered = await liveComposer();
    const caretColor = RGBA.fromHex(THEME.prompt).toInts().slice(0, 3).join(",");
    const hasCaret = (): boolean =>
      rendered
        .captureSpans()
        .lines.flatMap((line) => line.spans)
        .some((span) => span.bg.toInts().slice(0, 3).join(",") === caretColor);
    expect(hasCaret()).toBe(true);

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(hasCaret()).toBe(false);

    rendered.mockInput.pressKey("z");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("z");
    expect(hasCaret()).toBe(true);

    rendered.renderer.destroy();
    store.setPrompt(null);
  });

  it("interrupts streaming-only work with Esc Esc", async () => {
    let interrupted = 0;
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setInterruptHandler(() => {
      interrupted += 1;
    });
    store.appendStream("response", "still streaming");
    await rendered.flush();

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(interrupted).toBe(1);

    store.finalizeStream();
    store.setInterruptHandler(null);
    rendered.renderer.destroy();
  });

  it("interrupts busy work with Esc Esc after the chat prompt is cleared", async () => {
    let interrupted = 0;
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    store.setChatBusy(true);
    store.setPrompt(null);
    store.setInterruptHandler(() => {
      interrupted += 1;
    });
    await rendered.flush();

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);

    expect(interrupted).toBe(1);
    // The stop is settled as one summary, taken the moment the keys were pressed.
    const stoppedContent = store.getDocumentSnapshot().entries.at(-1)?.content;
    const stopped = stoppedContent?.kind === "stopped" ? stoppedContent.summary : undefined;
    expect(stopped).toMatchObject({ done: ["nothing was changed"], notDone: [] });
    expect(rendered.captureCharFrame()).toContain("stopped by you after");
    store.setInterruptHandler(null);
    store.setChatBusy(false);
    rendered.renderer.destroy();
  });

  it("draws the wizard menu as the home screen", async () => {
    // The wizard publishes its menu as data, so a renderer that cannot paint an
    // Ink element can still draw the flow. Without this the fullscreen
    // interface could not reach a chat session at all.
    const text = await frame(() => {
      store.setActiveMenu({
        kind: "menu",
        options: [
          { label: "Start chatting", value: "chat" },
          { label: "Create an agent", value: "create" },
        ],
      });
    });
    expect(text).toContain("Start chatting");
    expect(text).toContain("Create an agent");
    store.setActiveMenu(null);
  });

  const homeSurface = (overrides: Partial<ActiveHome> = {}): ActiveHome => ({
    kind: "home",
    shownAt: 1,
    agents: [
      { id: "sol", name: "sol", model: "gpt-5.6-sol", persona: "default", lastUsed: "now" },
      { id: "luna", name: "luna", model: "gpt-5.6-luna", persona: "default" },
    ],
    agentCount: 2,
    targetAgentId: "sol",
    waiting: [],
    commands: HOME_COMMANDS,
    ...overrides,
  });

  it("draws the home surface the wizard publishes", async () => {
    const text = await frame(() => {
      store.setActiveMenu(homeSurface());
    });
    expect(text).toContain("+ New conversation");
    expect(text).toContain("with sol");
    expect(text).toContain("Start with another agent");
    store.setActiveMenu(null);
  });

  it("sends the typed first message to the agent chosen with the arrows", async () => {
    const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
    });
    await renderOnce();
    const answers: { value: string; text?: string }[] = [];
    updateForTest(() => {
      store.setActiveMenu(homeSurface(), (result) => {
        if (result.kind === "select") {
          answers.push({
            value: result.value,
            ...(result.text === undefined ? {} : { text: result.text }),
          });
        }
      });
    });
    await flush();
    mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(flush);
    for (const character of "hi there") {
      mockInput.pressKey(character === " " ? " " : character);
    }
    await settleKeypress(flush);
    mockInput.pressKey("RETURN");
    await settleKeypress(flush);
    renderer.destroy();
    expect(answers).toEqual([{ value: "start:luna", text: "hi there" }]);
  });

  it("keeps the choice and the typing when home is refreshed, and resets on a new showing", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    const answers: string[] = [];
    const record = (result: { kind: string; value?: string }): void => {
      answers.push(result.value ?? result.kind);
    };
    updateForTest(() => {
      store.setActiveMenu(homeSurface(), record);
    });
    await flush();
    mockInput.pressKey("ARROW_DOWN");
    mockInput.pressKey("k");
    await settleKeypress(flush);
    updateForTest(() => {
      store.refreshActiveMenu(
        homeSurface({
          waiting: [
            {
              key: "1",
              value: "open:sol:c1",
              title: "Wedding venue",
              agent: "sol",
              reason: "question",
              age: "1d ago",
            },
          ],
        }),
      );
    });
    await flush();
    const refreshed = captureCharFrame();
    expect(refreshed).toContain("with luna");
    expect(refreshed).toContain("Wedding venue");
    // Letters always type on home; none of them is a shortcut.
    mockInput.pressKey("r");
    await settleKeypress(flush);
    expect(answers).toEqual([]);
    expect(captureCharFrame()).toContain("kr");
    updateForTest(() => {
      store.setActiveMenu(homeSurface({ shownAt: 2 }), record);
    });
    await flush();
    const fresh = captureCharFrame();
    renderer.destroy();
    store.setActiveMenu(null);
    expect(fresh).toContain("with sol");
    expect(fresh).toContain("Type / to get started, or type your first message");
  });

  it("runs a slash command from the home composer without starting a conversation", async () => {
    const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
    });
    await renderOnce();
    const answers: string[] = [];
    updateForTest(() => {
      store.setActiveMenu(homeSurface(), (result) => {
        answers.push(result.kind === "select" ? result.value : "exit");
      });
    });
    await flush();
    for (const character of "/res") {
      mockInput.pressKey(character);
    }
    await settleKeypress(flush);
    mockInput.pressKey("RETURN");
    await settleKeypress(flush);
    renderer.destroy();
    expect(answers).toEqual(["resume-conversation"]);
  });

  it("quits home with esc on an empty composer and with ctrl+c", async () => {
    for (const quit of ["escape", "ctrl-c"] as const) {
      const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
        width: WIDTH,
        height: HEIGHT,
      });
      await renderOnce();
      const answers: string[] = [];
      updateForTest(() => {
        store.setActiveMenu(homeSurface(), (result) => {
          answers.push(result.kind);
        });
      });
      await flush();
      if (quit === "escape") {
        mockInput.pressKey("ESCAPE");
      } else {
        mockInput.pressKey("c", { ctrl: true });
      }
      await settleKeypress(flush);
      renderer.destroy();
      expect(answers).toEqual(["exit"]);
    }
  });

  it("drops a refresh for a menu that was already answered", () => {
    store.setActiveMenu(null);
    store.refreshActiveMenu(homeSurface());
    expect(store.getActiveMenuSnapshot()).toBeNull();
  });

  it("draws the agent picker with the title that says why the list is open", async () => {
    const text = await frame(() => {
      store.setActiveMenu({
        kind: "agents",
        title: "delete an agent",
        action: "delete",
        agents: [
          { id: "a1", name: "Basil", model: "claude-sonnet-4", persona: "default", lastUsed: true },
          { id: "a2", name: "Cass", model: "gpt-5", persona: "default" },
        ],
      });
    });
    expect(text).toContain("delete an agent");
    expect(text).toContain("Basil");
    expect(text).toContain("enter delete");
    expect(text).not.toContain("enter start");
    store.setActiveMenu(null);
  });

  it("returns from the agent picker on escape without selecting", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "agents",
        title: "pick an agent",
        action: "start",
        agents: [{ id: "a1", name: "Basil", model: "claude-sonnet-4", persona: "default" }],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT" : result.value),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    store.setActiveMenu(null);
    expect(selected).toEqual(["EXIT"]);
  });

  it("filters the agent picker by typing and starts the match with enter", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "agents",
        title: "pick an agent",
        action: "start",
        initialIndex: 0,
        agents: [
          { id: "a1", name: "chatgpt-sol", model: "chatgpt/gpt-6-sol", persona: "default" },
          { id: "a2", name: "luna", model: "openai/gpt-5.6-luna", persona: "default" },
          { id: "a3", name: "nano", model: "openai/gpt-5.4-nano", persona: "default" },
        ],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT" : result.value),
    );
    await rendered.flush();
    for (const key of ["n", "a", "n", "o"]) {
      rendered.mockInput.pressKey(key);
      await settleKeypress(rendered.flush);
    }
    const filtered = rendered.captureCharFrame();
    expect(filtered).toContain("nano");
    expect(filtered).not.toContain("chatgpt-sol");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    store.setActiveMenu(null);
    expect(selected).toEqual(["a3"]);
  });

  it("starts the selected agent from the picker with enter", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "agents",
        title: "pick an agent",
        action: "start",
        agents: [
          { id: "a1", name: "Basil", model: "claude-sonnet-4", persona: "default" },
          { id: "a2", name: "Cass", model: "gpt-5", persona: "default" },
        ],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT" : result.value),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    store.setActiveMenu(null);
    expect(selected).toEqual(["a2"]);
  });

  it("draws every agent on the list-agents screen", async () => {
    const text = await frame(() => {
      store.setActiveMenu({
        kind: "agents",
        title: "agents",
        action: "details",
        agents: [
          { id: "a1", name: "doitall", model: "claude-sonnet-4", persona: "default" },
          { id: "a2", name: "qwen-coder", model: "qwen2.5-coder", persona: "default" },
        ],
      });
    });
    expect(text).toContain("doitall");
    expect(text).toContain("qwen-coder");
    expect(text).toContain("claude-sonnet-4");
    expect(text).toContain("qwen2.5-coder");
    expect(text).toContain("enter details");
    expect(text).not.toContain("enter start");
    store.setActiveMenu(null);
  });

  it("selects an agent on Enter and leaves the list on Escape", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "agents",
        title: "agents",
        action: "details",
        agents: [
          { id: "a1", name: "doitall", model: "claude-sonnet-4", persona: "default" },
          { id: "a2", name: "qwen-coder", model: "qwen2.5-coder", persona: "default" },
        ],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT" : result.value),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("doitall");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(selected).toEqual(["a1"]);

    selected.length = 0;
    store.setActiveMenu(
      {
        kind: "agents",
        title: "agents",
        action: "details",
        agents: [{ id: "a1", name: "doitall", model: "claude-sonnet-4", persona: "default" }],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT" : result.value),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);

    rendered.renderer.destroy();
    store.setActiveMenu(null);
    expect(selected).toEqual(["EXIT"]);
  });

  it("says what to do when the agent list is empty", async () => {
    const text = await frame(() => {
      store.setActiveMenu({
        kind: "agents",
        title: "pick an agent",
        action: "start",
        agents: [],
      });
    });
    expect(text).toContain("No agents yet.");
    expect(text).toContain("Create agent");
    expect(text).toContain("esc");
    expect(text).not.toContain("move");
    store.setActiveMenu(null);
  });

  it("opens a scrollable detail screen and returns on Escape", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 60, height: 14 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "agent-details",
        name: "Research",
        fields: [
          { section: "Model", label: "Provider", value: "vllm" },
          { section: "Model", label: "Model", value: "qwen" },
          { section: "Model", label: "Input price", value: "$0/M tokens" },
          { section: "Model", label: "Output price", value: "$0/M tokens" },
          { section: "Model", label: "Host URL", value: "http://gpu.example:8000/v1" },
          { section: "Access", label: "Tools denied", value: "execute_command" },
        ],
      },
      (result) => selected.push(result.kind),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("agent: Research");
    expect(rendered.captureCharFrame()).toContain("Input price");
    for (let index = 0; index < 3; index += 1) {
      rendered.mockInput.pressKey("ARROWDOWN");
      await settleKeypress(rendered.flush);
    }
    expect(rendered.captureCharFrame()).toContain("Tools denied");
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(selected).toEqual(["exit"]);
  });

  it("filters skills, opens details, returns to the filtered list, then closes", async () => {
    const completed: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 60, height: 14 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "skills",
        skills: [
          {
            name: "calendar",
            source: "builtin",
            description: "Manage events",
            path: "/skills/calendar",
          },
          { name: "research", source: "plugin", description: "Read papers in full", path: "" },
        ],
      },
      (result) => completed.push(result.kind),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("calendar");
    expect(rendered.captureCharFrame()).toContain("research");

    for (const letter of "plugin") {
      rendered.mockInput.pressKey(letter);
      await settleKeypress(rendered.flush);
    }
    expect(rendered.captureCharFrame()).toContain("research");
    expect(rendered.captureCharFrame()).not.toContain("calendar");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("Read papers in full");
    expect(completed).toEqual([]);

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("research");
    expect(rendered.captureCharFrame()).not.toContain("calendar");
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(completed).toEqual(["exit"]);
  });

  it("keeps a data-only menu fullscreen without falling back", async () => {
    let fallbackRequests = 0;
    const unregisterFallback = store.registerRendererFallbackHandler(() => {
      fallbackRequests += 1;
    });
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();

    store.setActiveMenu({
      kind: "menu",
      options: [{ label: "Stay fullscreen", value: "stay" }],
    });
    await rendered.flush();
    await Promise.resolve();

    expect(rendered.captureCharFrame()).toContain("Stay fullscreen");
    expect(fallbackRequests).toBe(0);

    rendered.renderer.destroy();
    store.setActiveMenu(null);
    unregisterFallback();
  });

  it("keeps the composer usable after a user message and an agent reply", async () => {
    const rendered = await liveComposer();
    store.printOutput({
      type: "user",
      message: "what is on Thursday?",
      timestamp: new Date(),
    });
    store.printOutput({
      type: "streamContent",
      message: "Thursday is free after two.",
      timestamp: new Date(),
    });
    store.setChatBusy(true);
    store.flushOutputBatchNow();
    await rendered.flush();
    store.setChatBusy(false);
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await rendered.flush();

    rendered.mockInput.pressKey("x");
    await settleKeypress(rendered.flush);
    const typed = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);

    expect(typed).toContain("x");
    expect(typed).toContain("up for history");
  });

  it("accepts typing into the composer while a chat prompt is live", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();

    for (const key of ["h", "e", "y"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    const typed = captureCharFrame();

    mockInput.pressKey("BACKSPACE");
    await settleKeypress(flush);
    const afterBackspace = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);

    expect(typed).toContain("hey");
    expect(afterBackspace).toContain("he");
    expect(afterBackspace).not.toContain("hey");
  });

  it("Cmd+Backspace deletes to the start of the line, not just one character", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();

    for (const key of ["h", "e", "y", " ", "t", "h", "e", "r", "e"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    const typed = captureCharFrame();

    mockInput.pressKey("BACKSPACE", { super: true });
    await settleKeypress(flush);
    const afterCmdBackspace = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);

    expect(typed).toContain("hey there");
    expect(afterCmdBackspace).not.toContain("hey there");
    expect(afterCmdBackspace).not.toContain("hey");
    expect(afterCmdBackspace).not.toContain("there");
  });

  it("Ctrl+U deletes to the start of the line", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();

    for (const key of ["h", "e", "y", " ", "t", "h", "e", "r", "e"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    const typed = captureCharFrame();

    mockInput.pressKey("u", { ctrl: true });
    await settleKeypress(flush);
    const afterCtrlU = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);

    expect(typed).toContain("hey there");
    expect(afterCtrlU).not.toContain("hey there");
    expect(afterCtrlU).not.toContain("hey");
    expect(afterCtrlU).not.toContain("there");
  });

  it("pastes into the composer, including newlines, without submitting", async () => {
    let submitted: string | undefined;
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({
      type: "chat",
      message: "",
      resolve: (value) => {
        submitted = String(value);
      },
    });
    await rendered.flush();

    await rendered.mockInput.pasteBracketedText("hello\nthere");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);

    expect(frame).toContain("hello");
    expect(frame).toContain("there");
    expect(submitted).toBeUndefined();
  });

  it("inserts a newline on Shift+Enter without submitting", async () => {
    let submitted: string | undefined;
    const rendered = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
      kittyKeyboard: true,
    });
    await rendered.renderOnce();
    store.setPrompt({
      type: "chat",
      message: "",
      resolve: (value) => {
        submitted = String(value);
      },
    });
    await rendered.flush();

    await typeInto(rendered.mockInput, rendered.flush, "hello");
    rendered.mockInput.pressKey("RETURN", { shift: true });
    await settleKeypress(rendered.flush);
    await typeInto(rendered.mockInput, rendered.flush, "world");
    const frame = rendered.captureCharFrame();

    expect(frame).toContain("hello");
    expect(frame).toContain("world");
    expect(submitted).toBeUndefined();

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    store.setPrompt(null);

    expect(submitted).toBe("hello\nworld");
  });

  it("inserts a paste at the caret rather than at the end", async () => {
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "ab");
    rendered.mockInput.pressKey("ARROW_LEFT");
    await settleKeypress(rendered.flush);
    await rendered.mockInput.pasteBracketedText("XY");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("aXYb");
  });

  it("drives text and password producers through the store and overlay", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    const producer = terminalProducer();

    const textResult = Effect.runPromise(
      producer.ask("Agent name", { simple: true, cancellable: true }),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("Agent name");
    await typeInto(rendered.mockInput, rendered.flush, "Scout");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await textResult).toBe("Scout");

    const passwordResult = Effect.runPromise(producer.password("API key"));
    await rendered.flush();
    await typeInto(rendered.mockInput, rendered.flush, "topsecret");
    const masked = rendered.captureCharFrame();
    expect(masked).toContain("API key");
    expect(masked).not.toContain("topsecret");
    expect(masked).toContain("*******et");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await passwordResult).toBe("topsecret");

    rendered.renderer.destroy();
  });

  it("masks a secret text prompt while typing and still submits the full key", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    const producer = terminalProducer();
    const apiKey = "c9706a74-71d7-4523-8044-29b01abff127";

    const secretResult = Effect.runPromise(
      producer.ask("Enter API Key for linkup:", { simple: true, secret: true }),
    );
    await rendered.flush();
    await typeInto(rendered.mockInput, rendered.flush, apiKey);
    const live = rendered.captureCharFrame();
    expect(live).toContain(`${"*".repeat(apiKey.length - 5)}ff127`);
    expect(live).not.toContain(apiKey);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await secretResult).toBe(apiKey);

    rendered.renderer.destroy();
  });

  it("rejects a secret API key prompt on escape and keeps the parent flow alive", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    const producer = terminalProducer();

    const cancelledKey = Effect.runPromise(
      producer.ask("Enter API Key for tavily:", { simple: true, secret: true }),
    );
    await rendered.flush();
    const promptFrame = rendered.captureCharFrame();
    expect(promptFrame).toContain("Enter API Key for tavily:");
    expect(promptFrame).toContain("to go back");
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(await cancelledKey).toBeUndefined();

    const selected = Effect.runPromise(
      producer.select("Which web search provider would you like to use?", {
        choices: [
          { name: "Tavily", value: "tavily" },
          { name: "Linkup", value: "linkup" },
        ],
      }),
    );
    await rendered.flush();
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain(
      "Which web search provider would you like to use?",
    );
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await selected).toBe("tavily");

    rendered.renderer.destroy();
  });

  it("drives select, checkbox, and questionnaire values from their producers", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 30 });
    await rendered.renderOnce();
    const terminal = terminalProducer();
    const enabledValue = { id: 2 };

    const selected = Effect.runPromise(
      terminal.select("Choose one", {
        choices: [
          { name: "Disabled", value: { id: 1 }, disabled: true },
          { name: "Enabled", value: enabledValue },
        ],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await selected).toBe(enabledValue);

    const defaultValue = { id: 4 };
    const defaulted = Effect.runPromise(
      terminal.select("Choose the default", {
        choices: [
          { name: "First", value: { id: 3 } },
          { name: "Default", value: defaultValue },
        ],
        default: defaultValue,
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await defaulted).toBe(defaultValue);

    const checked = Effect.runPromise(
      terminal.checkbox("Choose several", {
        choices: [
          { name: "Alpha", value: "alpha" },
          { name: "Beta", value: "beta" },
        ],
        default: ["beta"],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey(" ");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await checked).toEqual(["alpha", "beta"]);

    const allChecked = Effect.runPromise(
      terminal.checkbox("Choose all", {
        choices: [
          { name: "Alpha", value: "alpha" },
          { name: "Beta", value: "beta" },
          { name: "Gamma", value: "gamma" },
        ],
        default: ["beta"],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await allChecked).toEqual(["alpha", "beta", "gamma"]);

    const allCleared = Effect.runPromise(
      terminal.checkbox("Clear all", {
        choices: [
          { name: "Alpha", value: "alpha" },
          { name: "Beta", value: "beta" },
        ],
        default: ["alpha", "beta"],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await allCleared).toEqual([]);

    const emptyChecked = Effect.runPromise(
      terminal.checkbox("Choose none", {
        choices: [
          { name: "Alpha", value: "alpha" },
          { name: "Beta", value: "beta" },
        ],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await emptyChecked).toEqual([]);

    const cancelledChecked = Effect.runPromise(
      terminal.checkbox("Choose or go back", {
        choices: [
          { name: "Alpha", value: "alpha" },
          { name: "Beta", value: "beta" },
        ],
        default: ["alpha"],
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(await cancelledChecked).toBeUndefined();

    const cancelledConfirm = Effect.runPromise(terminal.confirm("Proceed?", true));
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(await cancelledConfirm).toBeUndefined();

    const presentation = presentationProducer();
    const questionnaire = Effect.runPromise(
      presentation.requestUserInput({
        question: "Which route?",
        suggestions: [
          { label: "North", value: "north" },
          { label: "South", value: "south" },
        ],
        allowCustom: false,
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await questionnaire).toEqual({ kind: "answered", response: "south" });

    rendered.renderer.destroy();
  });

  it("answers a question with its number, and a yes/no question with y or n", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 30 });
    await rendered.renderOnce();
    const presentation = presentationProducer();

    const picked = Effect.runPromise(
      presentation.requestUserInput({
        question: "Which venue?",
        suggestions: [
          { label: "Lisbon Loft", value: "loft" },
          { label: "Casa do Jazz", value: "casa" },
          { label: "The Blue Room", value: "blue" },
        ],
        allowCustom: true,
      }),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("Something else");
    rendered.mockInput.pressKey("2");
    await settleKeypress(rendered.flush);
    expect(await picked).toEqual({ kind: "answered", response: "casa" });

    const answered = Effect.runPromise(
      presentation.requestUserInput({
        question: "Move the Q3 review to Friday?",
        suggestions: [
          { label: "Yes, move it", value: "yes" },
          { label: "No, keep Thursday", value: "no" },
        ],
        allowCustom: true,
      }),
    );
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("y/n answer");
    rendered.mockInput.pressKey("n");
    await settleKeypress(rendered.flush);
    expect(await answered).toEqual({ kind: "answered", response: "no" });

    rendered.renderer.destroy();
  });

  it("takes the select-all key as text on the free-text row of a multiple-answer question", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 30 });
    await rendered.renderOnce();
    const answered = Effect.runPromise(
      presentationProducer().requestUserInput({
        question: "Which venues?",
        suggestions: [
          { label: "Lisbon Loft", value: "loft" },
          { label: "Casa do Jazz", value: "casa" },
        ],
        allowCustom: true,
        allowMultiple: true,
      }),
    );
    await rendered.flush();
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);

    expect(rendered.captureCharFrame()).toContain("0 selected");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await answered).toEqual({ kind: "answered", response: "a" });

    rendered.renderer.destroy();
  });

  it("drives the filepicker producer through filesystem scan and selection", async () => {
    const basePath = await fs.mkdtemp(path.join(os.tmpdir(), "jazz-filepicker-"));
    const selectedPath = path.join(basePath, "choice.txt");
    await fs.writeFile(selectedPath, "pick me");
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 30 });
    await rendered.renderOnce();

    try {
      const result = Effect.runPromise(
        presentationProducer().requestFilePicker({
          message: "Pick a file",
          basePath,
          extensions: ["txt"],
        }),
      );
      // The picker scans the directory on disk, so wait for its entries on screen.
      expect(await frameWhen(rendered, (frame) => frame.includes("choice.txt"))).toContain(
        "choice.txt",
      );
      rendered.mockInput.pressKey("RETURN");
      await settleKeypress(rendered.flush);
      expect(await result).toBe(selectedPath);
    } finally {
      rendered.renderer.destroy();
      await fs.rm(basePath, { recursive: true, force: true });
    }
  });

  it("hydrates a prompt published before the fullscreen bridge mounts", async () => {
    store.setPrompt({
      type: "text",
      message: "Already waiting",
      resolve: () => undefined,
    });
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("Already waiting");
    rendered.renderer.destroy();
  });

  it("handles hidden, confirm, search, and cancellable prompt keys", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    const resolved: unknown[] = [];

    store.setPrompt({
      type: "hidden",
      message: "Continue",
      resolve: (value) => resolved.push(value),
    });
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);

    store.setPrompt({
      type: "hidden",
      message: "Continue",
      resolve: (value) => resolved.push(value),
    });
    await rendered.flush();
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    store.setPrompt({
      type: "confirm",
      message: "Proceed?",
      options: { defaultValue: false },
      resolve: (value) => resolved.push(value),
    });
    await rendered.flush();
    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    store.setPrompt({
      type: "search",
      message: "Find one",
      options: {
        choices: [
          { label: "Blocked banana", value: "blocked", disabled: true },
          { label: "Apple", value: "apple" },
          { label: "Banana", value: "banana" },
        ],
      },
      resolve: (value) => resolved.push(value),
    });
    await rendered.flush();
    await typeInto(rendered.mockInput, rendered.flush, "Banana");
    expect(rendered.captureCharFrame()).toContain("Banana");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    let cancelled = false;
    store.setPrompt({
      type: "select",
      message: "Cancel me",
      options: { choices: [{ label: "Only", value: "only" }] },
      resolve: () => undefined,
      reject: () => {
        cancelled = true;
      },
    });
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);

    rendered.renderer.destroy();
    expect(resolved).toEqual(["", "", true, "banana"]);
    expect(cancelled).toBe(true);
  });

  it("runs a highlighted row's action on ctrl+x only once confirmed", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    const resolved: unknown[] = [];
    store.setPrompt({
      type: "search",
      message: "Which conversation?",
      options: {
        choices: [
          { label: "Find leads", value: "resume:0", action: { label: "end goal", value: "end:0" } },
          { label: "Wedding venue", value: "resume:1" },
        ],
      },
      resolve: (value) => resolved.push(value),
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("end goal");

    rendered.mockInput.pressKey("x", { ctrl: true });
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain('end goal: "Find leads"');
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(resolved).toEqual([]);

    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).not.toContain("end goal");
    rendered.mockInput.pressKey("x", { ctrl: true });
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).not.toContain("end goal");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("x", { ctrl: true });
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(resolved).toEqual(["end:0"]);
  });

  it("windows a long select, filters by typing, and wraps selection", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 28 });
    await rendered.renderOnce();
    const choices = Array.from({ length: 24 }, (_, index) => ({
      label: `Provider ${String(index + 1).padStart(2, "0")}`,
      value: `provider-${String(index + 1)}`,
    }));
    const selected: unknown[] = [];

    store.setPrompt({
      type: "select",
      message: "Which LLM provider would you like to use?",
      options: { choices },
      resolve: (value) => selected.push(value),
    });
    await rendered.flush();
    const opened = rendered.captureCharFrame();
    expect(opened).toContain("Provider 01");
    expect(opened).toContain("Provider 10");
    expect(opened).not.toContain("Provider 11");
    expect(opened).toContain("Type to filter");

    rendered.mockInput.pressKey("ARROW_UP");
    await settleKeypress(rendered.flush);
    const wrapped = rendered.captureCharFrame();
    expect(wrapped).toContain("Provider 24");
    expect(wrapped).not.toContain("Provider 01");

    await typeInto(rendered.mockInput, rendered.flush, "03");
    const filtered = rendered.captureCharFrame();
    expect(filtered).toContain("Provider 03");
    expect(filtered).not.toContain("Provider 24");
    expect(filtered).not.toContain("Provider 01");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(selected).toEqual(["provider-3"]);
  });

  it("submits typed filter text on a select that accepts a typed answer", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 28 });
    await rendered.renderOnce();
    const selected: unknown[] = [];
    const typed: string[] = [];

    store.setPrompt({
      type: "select",
      message: "Pick a branch",
      options: {
        choices: [
          { label: "main", value: "main" },
          { label: "develop", value: "develop" },
        ],
        resolveTypedAnswer: (text) => typed.push(text),
      },
      resolve: (value) => selected.push(value),
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).not.toContain("Your own answer");

    await typeInto(rendered.mockInput, rendered.flush, "ma");
    const partial = rendered.captureCharFrame();
    expect(partial).toContain("main");
    expect(partial).toContain("Your own answer");

    await typeInto(rendered.mockInput, rendered.flush, "ster");
    const noMatch = rendered.captureCharFrame();
    expect(noMatch).toContain("master");
    expect(noMatch).not.toContain("No matching options");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(typed).toEqual(["master"]);
    expect(selected).toEqual([]);
  });

  it("still resolves the matching choice first when a typed answer is offered", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 28 });
    await rendered.renderOnce();
    const selected: unknown[] = [];
    const typed: string[] = [];

    store.setPrompt({
      type: "select",
      message: "Pick a branch",
      options: {
        choices: [
          { label: "main", value: "main" },
          { label: "develop", value: "develop" },
        ],
        resolveTypedAnswer: (text) => typed.push(text),
      },
      resolve: (value) => selected.push(value),
    });
    await rendered.flush();
    await typeInto(rendered.mockInput, rendered.flush, "ma");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(selected).toEqual(["main"]);
    expect(typed).toEqual([]);
  });

  it("moves onto the typed answer row with the arrow keys", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: 28 });
    await rendered.renderOnce();
    const typed: string[] = [];

    store.setPrompt({
      type: "select",
      message: "Pick a branch",
      options: {
        choices: [{ label: "main", value: "main" }],
        resolveTypedAnswer: (text) => typed.push(text),
      },
      resolve: () => undefined,
    });
    await rendered.flush();
    await typeInto(rendered.mockInput, rendered.flush, "ma");
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.renderer.destroy();
    expect(typed).toEqual(["ma"]);
  });

  it("navigates the wizard menu with arrows and selects with enter", async () => {
    // The wizard menu renders through Home, which is content passed *into*
    // App as overrideContent rather than returned in App's place — because
    // App's own useKeyboard call has to stay mounted for anything to receive a
    // key at all. An earlier version returned the menu screen directly from
    // this component, above App, so nothing on it could be navigated: not
    // arrows, not enter, not even Ctrl+C.
    const selected: string[] = [];
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: 100, height: 28 },
    );
    await renderOnce();
    store.setActiveMenu(
      {
        kind: "menu",
        options: [
          { label: "Start chatting", value: "chat" },
          { label: "Create an agent", value: "create" },
          { label: "Exit", value: "exit" },
        ],
      },
      (result) => selected.push(result.kind === "exit" ? "EXIT-CALLED" : result.value),
    );
    await flush();
    const before = captureCharFrame();

    mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(flush);
    const afterDown = captureCharFrame();

    mockInput.pressKey("RETURN");
    await settleKeypress(flush);

    renderer.destroy();
    store.setActiveMenu(null);

    expect(afterDown).not.toBe(before);
    expect(selected).toEqual(["create"]);
  });

  it("navigates the wizard from application-cursor and vim keys", async () => {
    const selected: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setActiveMenu(
      {
        kind: "menu",
        options: [
          { label: "Start chatting", value: "chat" },
          { label: "Create an agent", value: "create" },
          { label: "Exit", value: "exit" },
        ],
      },
      (result) => {
        if (result.kind === "select") {
          selected.push(result.value);
        }
      },
    );
    await rendered.flush();

    rendered.mockInput.pressKey("\x1bOB");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("j");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    rendered.renderer.destroy();
    store.setActiveMenu(null);
    expect(selected).toEqual(["exit"]);
  });

  it("starts a replacement document at its live edge within the same conversation", async () => {
    store.setCurrentConversation({ agentId: "sol", conversationId: "same-conversation" });
    const rendered = await liveComposer();
    const history = (prefix: string) =>
      Array.from({ length: 100 }, (_, index) => `${prefix}-${String(index).padStart(3, "0")}`).join(
        "\n\n",
      );
    try {
      updateForTest(() => {
        store.printContent({ kind: "agent", markdown: history("retired") });
        store.flushOutputBatchNow();
      });
      await rendered.flush();
      rendered.mockInput.pressKey("\u001b[5~");
      await rendered.flush();
      expect(rendered.captureCharFrame()).not.toContain("retired-099");
      updateForTest(() => {
        store.clearOutputs();
        store.printContent({ kind: "agent", markdown: history("replacement") });
        store.flushOutputBatchNow();
      });
      await rendered.flush();
      expect(store.getSessionSnapshot().currentConversation?.conversationId).toBe(
        "same-conversation",
      );
      expect(rendered.captureCharFrame()).toContain("replacement-099");
      expect(rendered.captureCharFrame()).not.toContain("new below");
    } finally {
      rendered.renderer.destroy();
      store.setPrompt(null);
    }
  });

  it("retires the viewport when replacement source reuses a document and entry ID", async () => {
    const documentId = "reused-conversation:main";
    const replacement = (prefix: string) => [
      {
        id: "reused-entry",
        timestamp: "2026-01-01T00:00:00.000Z",
        content: {
          kind: "agent" as const,
          markdown: Array.from(
            { length: 100 },
            (_, index) => `${prefix}-${String(index).padStart(3, "0")}`,
          ).join("\n\n"),
        },
      },
    ];
    store.replaceDocument(documentId, replacement("retired"));
    const rendered = await liveComposer();
    try {
      rendered.mockInput.pressKey("\u001b[5~");
      await rendered.flush();
      expect(rendered.captureCharFrame()).not.toContain("retired-099");
      updateForTest(() => store.replaceDocument(documentId, replacement("replacement")));
      await rendered.flush();
      expect(store.getDocumentSnapshot().id).toBe(documentId);
      expect(rendered.captureCharFrame()).toContain("replacement-099");
      expect(rendered.captureCharFrame()).not.toContain("new below");
    } finally {
      rendered.renderer.destroy();
      store.setPrompt(null);
    }
  });

  it("scrolls older transcript lines into view with the mouse wheel", async () => {
    const rendered = await liveComposer();
    for (let index = 0; index < 40; index++) {
      store.printOutput({
        type: "log",
        message: `line-${String(index).padStart(2, "0")} unique-marker`,
        timestamp: new Date(),
      });
    }
    store.flushOutputBatchNow();
    await rendered.flush();
    await settleKeypress(rendered.flush);
    const atBottom = rendered.captureCharFrame();
    expect(atBottom).toContain("line-39");
    expect(atBottom).not.toContain("line-00");

    for (let step = 0; step < 40; step++) {
      await rendered.mockMouse.scroll(20, 8, "up");
      await settleKeypress(rendered.flush);
    }
    const scrolled = rendered.captureCharFrame();
    expect(scrolled).toContain("line-00");
    expect(scrolled).not.toContain("line-39");

    store.printOutput({
      type: "log",
      message: "line-40 unique-marker",
      timestamp: new Date(),
    });
    store.flushOutputBatchNow();
    await rendered.flush();
    await settleKeypress(rendered.flush);
    const whileGenerating = rendered.captureCharFrame();
    expect(whileGenerating).toContain("line-00");
    expect(whileGenerating).not.toContain("line-40");

    for (let step = 0; step < 41; step++) {
      await rendered.mockMouse.scroll(20, 8, "down");
      await settleKeypress(rendered.flush);
    }
    const back = rendered.captureCharFrame();

    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(back).toContain("line-39");
    expect(back).not.toContain("line-00");
  });

  it("jumps to the composer when typing from the transcript", async () => {
    const rendered = await liveComposer();
    for (let index = 0; index < 8; index++) {
      store.printOutput({
        type: "log",
        message: `line-${String(index).padStart(2, "0")} unique-marker`,
        timestamp: new Date(),
      });
    }
    store.flushOutputBatchNow();
    await rendered.flush();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).not.toContain("up for history");

    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);
    const typed = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(typed).toContain("a");
    expect(typed).toContain("up for history");
  });

  it("pastes into the composer while the transcript has focus", async () => {
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).not.toContain("up for history");

    await rendered.mockInput.pasteBracketedText("pasted-while-scrolled");
    await settleKeypress(rendered.flush);
    const pasted = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(pasted).toContain("pasted-while-scrolled");
    expect(pasted).toContain("up for history");
  });

  it("drains buffered stdin so a pending Enter cannot land on a new card", () => {
    const leftover: Array<string | Buffer> = ["\r", "a"];
    const stdin = partialFake<NodeJS.ReadStream>({
      readable: true,
      read: () => leftover.shift() ?? null,
    });
    flushPendingTerminalKeys(stdin);
    expect(leftover).toEqual([]);
  });

  it("does not resolve a producer approval from queued Enter or a during the deny-only window", async () => {
    let settled: { approved: boolean } | undefined;
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    const pending = Effect.runPromise(
      presentationProducer().requestApproval({
        toolCallId: "call-cal",
        toolName: "calendar_create",
        executeToolName: "calendar_create",
        message: "This invitation will be sent immediately.",
        executeArgs: {
          account: "user@example.com",
          title: "Planning",
          field1: "one",
          field2: "two",
          field3: "three",
          field4: "four",
          field5: "five",
          field6: "six",
          field7: "seven",
          field8: "eight",
          field9: "nine",
        },
      }),
    );
    void pending.then((outcome) => {
      settled = outcome;
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("field9");
    expect(rendered.captureCharFrame()).toContain("cancel");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);
    expect(settled).toBeUndefined();

    await afterArming(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await pending).toEqual({ approved: true });

    rendered.renderer.destroy();
  });

  async function armedApproval(toolName = "http_request"): Promise<{
    rendered: Awaited<ReturnType<typeof renderForTest>>;
    outcome: Promise<unknown>;
  }> {
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    const outcome = Effect.runPromise(
      presentationProducer().requestApproval({
        toolCallId: "call-http",
        toolName,
        executeToolName: toolName,
        message: `${toolName} sends data off this machine.`,
        executeArgs:
          toolName === "http_request"
            ? { method: "GET", url: "https://example.com/data" }
            : { to: "other@example.com", body: "test message" },
      }),
    );
    await rendered.flush();
    await afterArming(rendered.flush);
    return { rendered, outcome };
  }

  it("right then enter grants always allow for the tool", async () => {
    const always = await armedApproval("email_send");
    always.rendered.mockInput.pressKey("ARROW_RIGHT");
    await settleKeypress(always.rendered.flush);
    always.rendered.mockInput.pressKey("RETURN");
    await settleKeypress(always.rendered.flush);
    expect(await always.outcome).toEqual({ approved: true, alwaysApproveTool: "email_send" });
    always.rendered.renderer.destroy();
  });

  it("accepts the current command and switches queued approvals to the live yolo policy", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, {
      width: MIN_WIDTH,
      height: MIN_HEIGHT,
    });
    await rendered.renderOnce();
    let mode: ChatApprovalMode = "safe";
    store.registerModeSwitchHandler((next) => {
      mode = next;
      store.setModeIsYolo(next === "yolo");
    });
    const presentation = presentationProducer();
    const request = (toolCallId: string, command: string) =>
      presentation.requestApproval({
        toolCallId,
        toolName: "execute_command",
        executeToolName: "execute_execute_command",
        message: `Run ${command}`,
        executeArgs: { command },
        isAutoApproved: () => shouldAutoApprove("high-risk", policyForChatMode(mode)),
      });

    try {
      const current = Effect.runPromise(request("first", "git add src/app.ts"));
      const queued = Effect.runPromise(request("second", "git commit -m example"));
      await rendered.flush();
      expect(store.getPromptSnapshot()?.options?.choices?.map((choice) => choice.label)).toContain(
        "Accept and switch to yolo mode",
      );
      expect(rendered.captureCharFrame()).toMatch(/Accept and switch to yolo *\n/);
      rendered.mockInput.pressKey("RETURN");
      await settleKeypress(rendered.flush);
      expect(store.getApprovalRequestSnapshot()).not.toBeNull();
      expect(store.getModeIsYolo()).toBe(false);

      await afterArming(rendered.flush);
      for (let index = 0; index < 3; index += 1) {
        rendered.mockInput.pressKey("ARROW_RIGHT");
        await settleKeypress(rendered.flush);
      }
      rendered.mockInput.pressKey("RETURN");
      await settleKeypress(rendered.flush);
      expect(await current).toEqual({ approved: true });
      expect(store.getModeIsYolo()).toBe(true);
      await Effect.runPromise(presentation.signalToolExecutionStarted());
      expect(await queued).toEqual({ approved: true });
      expect(store.getApprovalRequestSnapshot()).toBeNull();
    } finally {
      store.registerModeSwitchHandler(null);
      rendered.renderer.destroy();
    }
  });

  it("walking right to the end and pressing enter rejects, asking what to do instead", async () => {
    const reject = await armedApproval();
    for (const key of ["ARROW_RIGHT", "ARROW_RIGHT", "ARROW_RIGHT"]) {
      reject.rendered.mockInput.pressKey(key);
      await settleKeypress(reject.rendered.flush);
    }
    reject.rendered.mockInput.pressKey("RETURN");
    await settleKeypress(reject.rendered.flush);
    expect(reject.rendered.captureCharFrame().toLowerCase()).toContain("instead");
    reject.rendered.renderer.destroy();
  });

  it("ignores the removed host and always keys on an HTTP approval", async () => {
    const trust = await armedApproval();
    let resolved = false;
    void trust.outcome.then(() => {
      resolved = true;
    });
    trust.rendered.mockInput.pressKey("h");
    trust.rendered.mockInput.pressKey("a");
    await settleKeypress(trust.rendered.flush);
    expect(resolved).toBe(false);
    trust.rendered.mockInput.pressKey("RETURN");
    await settleKeypress(trust.rendered.flush);
    expect(await trust.outcome).toEqual({ approved: true });
    trust.rendered.renderer.destroy();
  });

  it("offers only individual decisions on HTTP approvals even in a safe-mode chat", async () => {
    store.registerModeSwitchHandler(() => undefined);
    const approval = await armedApproval();
    try {
      expect(approval.rendered.captureCharFrame()).not.toContain("switch to yolo");
      expect(store.getPromptSnapshot()?.options?.choices?.map((choice) => choice.value)).toEqual([
        "yes",
        "no",
      ]);
      approval.rendered.mockInput.pressKey("RETURN");
      await settleKeypress(approval.rendered.flush);
      expect(await approval.outcome).toEqual({ approved: true });
    } finally {
      store.registerModeSwitchHandler(null);
      approval.rendered.renderer.destroy();
    }
  });

  it("navigates directly from HTTP accept to reject", async () => {
    const trust = await armedApproval();
    trust.rendered.mockInput.pressKey("ARROW_RIGHT");
    await settleKeypress(trust.rendered.flush);
    trust.rendered.mockInput.pressKey("RETURN");
    await settleKeypress(trust.rendered.flush);
    expect(trust.rendered.captureCharFrame().toLowerCase()).toContain("instead");
    trust.rendered.renderer.destroy();
  });

  it("still accepts on a bare enter, since focus starts on accept", async () => {
    const accept = await armedApproval();
    accept.rendered.mockInput.pressKey("RETURN");
    await settleKeypress(accept.rendered.flush);
    expect(await accept.outcome).toEqual({ approved: true });
    accept.rendered.renderer.destroy();
  });

  it("keeps reject available from a producer while accept is still inert", async () => {
    let settled: { approved: boolean } | undefined;
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    const pending = Effect.runPromise(
      presentationProducer().requestApproval({
        toolCallId: "call-mail",
        toolName: "email_send",
        executeToolName: "email_send",
        message: "This message will leave the machine.",
        executeArgs: { account: "user@example.com", to: "other@example.com" },
      }),
    );
    void pending.then((outcome) => {
      settled = outcome;
    });
    await rendered.flush();

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(settled).toBeUndefined();
    expect(rendered.captureCharFrame().toLowerCase()).toContain("instead");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(await pending).toEqual({ approved: false });

    rendered.renderer.destroy();
  });

  it("accepts only denial until an approval has armed", async () => {
    const decisions: string[] = [];
    const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
      width: 100,
      height: 28,
    });
    await renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices: [] },
      resolve: (value) => decisions.push(String(value)),
    });
    store.setApprovalRequest({
      toolName: "calendar_create",
      executeToolName: "calendar_create",
      message: "This invitation will be sent immediately.",
      args: { account: "user@example.com", title: "Planning" },
    });
    await flush();

    mockInput.pressKey("RETURN");
    await settleKeypress(flush);
    mockInput.pressKey("a");
    await settleKeypress(flush);
    expect(decisions).toEqual([]);

    await afterArming(flush);
    mockInput.pressKey("RETURN");
    await settleKeypress(flush);

    renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
    expect(decisions).toEqual(["yes"]);
  });

  it("keeps immediate rejection available and renders every approval field", async () => {
    const decisions: string[] = [];
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: 100, height: 40 },
    );
    await renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices: [] },
      resolve: (value) => decisions.push(String(value)),
    });
    store.setApprovalRequest({
      toolName: "calendar_create",
      executeToolName: "calendar_create",
      message: "This invitation will be sent immediately.",
      args: {
        account: "user@example.com",
        field1: "one",
        field2: "two",
        field3: "three",
        field4: "four",
        field5: "five",
        field6: "six",
        field7: "seven",
        field8: "eight",
        field9: "nine",
      },
    });
    await flush();
    expect(captureCharFrame()).toContain("field9");

    mockInput.pressKey("ESCAPE");
    await settleKeypress(flush);

    renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
    expect(decisions).toEqual(["no"]);
  });

  it("shows a long shell command whole, as code, with its consequence on the title row", async () => {
    const TAIL = "AND-THEN-RM-RF-TMP-BUILD";
    const command = `${"a".repeat(160)} ${TAIL}`;
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 28 });
    await rendered.renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices: [] },
      resolve: () => undefined,
    });
    store.setApprovalRequest({
      toolName: "execute_command",
      executeToolName: "execute_execute_command",
      message: "This command will be executed on your system.",
      args: { command },
    });
    await rendered.flush();

    const frame = rendered.captureCharFrame();
    // The tail of a command is the part an approval exists to show, so it is never cropped.
    expect(frame).toContain(TAIL);
    expect(frame).toContain("$ aaaa");
    expect(frame).toContain("changes this machine");
    expect(frame).not.toContain("This command will be executed");

    rendered.renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
  });

  it("lets the user inspect overflowed approval fields before deciding", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 16 });
    await rendered.renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices: [] },
      resolve: () => undefined,
    });
    store.setApprovalRequest({
      toolName: "calendar_create",
      executeToolName: "calendar_create",
      message: "This invitation will be sent immediately.",
      args: Object.fromEntries(
        Array.from({ length: 12 }, (_, index) => [`field${String(index + 1)}`, index + 1]),
      ),
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).not.toContain("field12");

    for (let index = 0; index < 7; index++) {
      rendered.mockInput.pressKey("ARROW_DOWN");
      await settleKeypress(rendered.flush);
    }
    expect(rendered.captureCharFrame()).toContain("field12");

    rendered.renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
  });

  it("names the HTTP method and permits only an individual URL-tool approval", async () => {
    const decisions: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 24 });
    await rendered.renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: {
        choices: [
          { label: "Yes", value: "yes" },
          { label: "Always tool", value: "always_tool" },
        ],
      },
      resolve: (value) => decisions.push(String(value)),
    });
    store.setApprovalRequest({
      toolName: "web_fetch",
      executeToolName: "web_fetch",
      message: "web_fetch sends data off this machine.",
      args: { url: "https://www.bing.com/search?q=PR4G", max_length: 15000 },
    });
    await rendered.flush();
    const frame = rendered.captureCharFrame();
    expect(frame).toMatch(/method\s+GET/);
    expect(frame).not.toContain("always");
    expect(frame).not.toContain("h host");
    await afterArming(rendered.flush);
    rendered.mockInput.pressKey("a");
    rendered.mockInput.pressKey("h");
    await settleKeypress(rendered.flush);
    expect(decisions).toEqual([]);
    expect(store.getApprovalRequestSnapshot()).not.toBeNull();
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(decisions).toEqual(["yes"]);

    rendered.renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
  });

  it("always-allows only the current command scope for shell approvals", async () => {
    const decisions: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 24 });
    await rendered.renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: {
        choices: [
          { label: "Yes", value: "yes" },
          { label: "Always command", value: "always_command" },
          { label: "Always tool", value: "always_tool" },
        ],
      },
      resolve: (value) => decisions.push(String(value)),
    });
    store.setApprovalRequest({
      toolName: "execute_command",
      executeToolName: "execute_command",
      message: "This command will modify the working tree.",
      args: { command: "git add src/app.ts" },
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("always allow git add");
    await afterArming(rendered.flush);
    rendered.mockInput.pressKey("a");
    await settleKeypress(rendered.flush);

    rendered.renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
    expect(decisions).toEqual(["always_command"]);
  });

  it("opens the edit path with `e` only once armed, and only for a tool that allows it", async () => {
    const decisions: string[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 24 });
    await rendered.renderOnce();
    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices: [{ label: "Yes", value: "yes" }] },
      resolve: (value) => decisions.push(String(value)),
    });
    store.setApprovalRequest({
      toolName: "execute_command",
      executeToolName: "execute_command",
      message: "This command will modify the working tree.",
      args: { command: "rm -rf ./build" },
      editableArg: "command",
    });
    await rendered.flush();
    expect(rendered.captureCharFrame()).toContain("e edit command");
    rendered.mockInput.pressKey("e");
    await settleKeypress(rendered.flush);
    expect(decisions).toEqual([]);

    await afterArming(rendered.flush);
    rendered.mockInput.pressKey("e");
    await settleKeypress(rendered.flush);
    expect(decisions).toEqual(["edit"]);

    rendered.renderer.destroy();
    store.setApprovalRequest(null);
    store.setPrompt(null);
  });

  // Ctrl+A and Cmd+A are "go to start of line" in the composer. The allowlist
  // `a` writes outlives the turn, so a caret keystroke must never grant it.
  it("does not always-allow on a modified `a`", async () => {
    const modified: readonly (string | Record<string, boolean>)[] = [
      { ctrl: true },
      { meta: true },
      // The raw bytes the real terminals send: the Ctrl+A control code, and
      // kitty's CSI-u encoding of Ctrl+A and Cmd+A.
      "\x01",
      "\x1b[97;5u",
      "\x1b[97;9u",
    ];
    for (const key of modified) {
      const decisions: string[] = [];
      const rendered = await renderForTest(<FullscreenBridge />, { width: 100, height: 24 });
      await rendered.renderOnce();
      store.setPrompt({
        type: "select",
        message: "Approve this action?",
        options: {
          choices: [
            { label: "Yes", value: "yes" },
            { label: "Always command", value: "always_command" },
          ],
        },
        resolve: (value) => decisions.push(String(value)),
      });
      store.setApprovalRequest({
        toolName: "execute_command",
        executeToolName: "execute_command",
        message: "This command will modify the working tree.",
        args: { command: "git push --force" },
      });
      await rendered.flush();
      await afterArming(rendered.flush);
      if (typeof key === "string") {
        rendered.mockInput.pressKey(key);
      } else {
        rendered.mockInput.pressKey("a", key);
      }
      await settleKeypress(rendered.flush);

      rendered.renderer.destroy();
      store.setApprovalRequest(null);
      store.setPrompt(null);
      expect(decisions).toEqual([]);
    }
  });

  it("stops a run on Ctrl+C from a control byte or the letter+flag shape", async () => {
    for (const key of ["\x03", { name: "c", ctrl: true }] as const) {
      let interrupted = 0;
      const originalKill = process.kill;
      const signals: string[] = [];
      process.kill = ((...args: unknown[]) => {
        signals.push(String(args[1] ?? ""));
        return true;
      }) as typeof process.kill;

      const rendered = await renderForTest(<FullscreenBridge />, {
        width: WIDTH,
        height: HEIGHT,
        exitOnCtrlC: false,
      });
      await rendered.renderOnce();
      store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
      store.setChatBusy(true);
      store.setInterruptHandler(() => {
        interrupted += 1;
      });
      await rendered.flush();
      await typeInto(rendered.mockInput, rendered.flush, "queued");

      if (typeof key === "string") {
        rendered.mockInput.pressKey(key);
      } else {
        rendered.mockInput.pressKey(key.name, { ctrl: key.ctrl });
      }
      await settleKeypress(rendered.flush);
      const frame = rendered.captureCharFrame();

      process.kill = originalKill;
      store.setInterruptHandler(null);
      store.setChatBusy(false);
      store.setPrompt(null);
      rendered.renderer.destroy();

      expect(interrupted).toBe(1);
      expect(signals).toEqual([]);
      expect(frame).toContain("queued");
      expect(frame).not.toMatch(/queuedc/);
    }
  });

  it("warns on the first idle Ctrl+C and quits the TUI on the second when there is no chat to return to, from a control byte or the letter+flag shape", async () => {
    for (const key of ["\x03", { name: "c", ctrl: true }] as const) {
      const originalKill = process.kill;
      const signals: string[] = [];
      process.kill = ((...args: unknown[]) => {
        signals.push(String(args[1] ?? ""));
        return true;
      }) as typeof process.kill;

      const rendered = await renderForTest(<FullscreenBridge />, {
        width: WIDTH,
        height: HEIGHT,
        exitOnCtrlC: false,
      });
      await rendered.renderOnce();
      const pressCtrlC = async (): Promise<void> => {
        if (typeof key === "string") {
          rendered.mockInput.pressKey(key);
        } else {
          rendered.mockInput.pressKey(key.name, { ctrl: key.ctrl });
        }
      };

      await pressCtrlC();
      await settleKeypress(rendered.flush);
      expect(signals).toEqual([]);

      await pressCtrlC();
      await settleKeypress(rendered.flush);

      process.kill = originalKill;
      rendered.renderer.destroy();

      expect(signals).toEqual(["SIGINT"]);
    }
  });

  it("returns to the main menu instead of quitting on the second idle Ctrl+C when a chat conversation is waiting for input", async () => {
    const resolved: unknown[] = [];
    const rendered = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
      exitOnCtrlC: false,
    });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: (value) => resolved.push(value) });
    await rendered.flush();

    const originalKill = process.kill;
    let killed = false;
    process.kill = ((..._args: unknown[]) => {
      killed = true;
      return true;
    }) as typeof process.kill;

    rendered.mockInput.pressKey("c", { ctrl: true });
    await settleKeypress(rendered.flush);
    expect(resolved).toEqual([]);

    rendered.mockInput.pressKey("c", { ctrl: true });
    await settleKeypress(rendered.flush);

    process.kill = originalKill;
    rendered.renderer.destroy();
    store.setPrompt(null);

    expect(killed).toBe(false);
    expect(resolved).toEqual(["/exit"]);
  });

  it("Ctrl+C reaches the handler even while a modal owns the keyboard", async () => {
    // The menu's own catch-all — consuming any key it does not recognise, so an
    // unrecognised key does not leak into the composer behind it — was placed
    // ahead of the Ctrl+C check and swallowed Ctrl+C along with everything
    // else. Ctrl+C is checked first now, specifically so no future modal can
    // make the same mistake.
    const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
      width: 100,
      height: 28,
      exitOnCtrlC: false,
    });
    await renderOnce();
    store.setActiveMenu({
      kind: "menu",
      options: [{ label: "x", value: "x" }],
    });
    await flush();

    const originalKill = process.kill;
    let killed = false;
    process.kill = ((..._args: unknown[]) => {
      killed = true;
      return true;
    }) as typeof process.kill;

    mockInput.pressKey("c", { ctrl: true });
    await settleKeypress(flush);
    expect(killed).toBe(false);

    mockInput.pressKey("c", { ctrl: true });
    await settleKeypress(flush);

    process.kill = originalKill;
    renderer.destroy();
    store.setActiveMenu(null);
    expect(killed).toBe(true);
  });

  it("does not interrupt or quit on Cmd+C or Ctrl+Shift+C", async () => {
    const chords = [
      "\x1b[99;9u",
      "\x1b[99;6u",
      { name: "c", super: true },
      { name: "c", ctrl: true, shift: true },
    ] as const;
    for (const key of chords) {
      let interrupted = 0;
      const originalKill = process.kill;
      const signals: string[] = [];
      process.kill = ((...args: unknown[]) => {
        signals.push(String(args[1] ?? ""));
        return true;
      }) as typeof process.kill;

      const rendered = await renderForTest(<FullscreenBridge />, {
        width: WIDTH,
        height: HEIGHT,
        exitOnCtrlC: false,
        kittyKeyboard: true,
      });
      await rendered.renderOnce();
      store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
      store.setChatBusy(true);
      store.setInterruptHandler(() => {
        interrupted += 1;
      });
      await rendered.flush();
      await typeInto(rendered.mockInput, rendered.flush, "queued");

      if (typeof key === "string") {
        rendered.mockInput.pressKey(key);
      } else {
        rendered.mockInput.pressKey(key.name, key);
      }
      await settleKeypress(rendered.flush);
      const frame = rendered.captureCharFrame();

      process.kill = originalKill;
      store.setInterruptHandler(null);
      store.setChatBusy(false);
      store.setPrompt(null);
      rendered.renderer.destroy();

      expect(interrupted).toBe(0);
      expect(signals).toEqual([]);
      expect(frame).toContain("queued");
      expect(frame).not.toMatch(/queuedc/);
    }
  });

  it("queues the draft and sends the queue now on Ctrl+Enter during a run", async () => {
    let interrupted = 0;
    const rendered = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
      kittyKeyboard: true,
    });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    store.setChatBusy(true);
    store.setInterruptHandler(() => {
      interrupted += 1;
    });
    await rendered.flush();

    await typeInto(rendered.mockInput, rendered.flush, "first");
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    await typeInto(rendered.mockInput, rendered.flush, "second");
    rendered.mockInput.pressKey("RETURN", { ctrl: true });
    await settleKeypress(rendered.flush);

    const queue = store.getMessageQueueSnapshot();
    const flushRequested = store.consumeFlushQueue();
    store.setInterruptHandler(null);
    store.setChatBusy(false);
    store.setPrompt(null);
    rendered.renderer.destroy();

    expect(queue).toEqual([
      { text: "first", lane: "steer" },
      { text: "second", lane: "steer" },
    ]);
    expect(flushRequested).toBe(true);
    expect(interrupted).toBe(1);
  });

  it("does nothing on Ctrl+Enter during a run with no draft and no queue", async () => {
    let interrupted = 0;
    const rendered = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
      kittyKeyboard: true,
    });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    store.setChatBusy(true);
    store.setInterruptHandler(() => {
      interrupted += 1;
    });
    await rendered.flush();

    rendered.mockInput.pressKey("RETURN", { ctrl: true });
    await settleKeypress(rendered.flush);

    const flushRequested = store.consumeFlushQueue();
    store.setInterruptHandler(null);
    store.setChatBusy(false);
    store.setPrompt(null);
    rendered.renderer.destroy();

    expect(flushRequested).toBe(false);
    expect(interrupted).toBe(0);
  });

  it("does not quit the TUI at idle on Cmd+C or Ctrl+Shift+C", async () => {
    const chords = [
      "\x1b[99;9u",
      "\x1b[99;6u",
      { name: "c", super: true },
      { name: "c", ctrl: true, shift: true },
    ] as const;
    for (const key of chords) {
      const originalKill = process.kill;
      const signals: string[] = [];
      process.kill = ((...args: unknown[]) => {
        signals.push(String(args[1] ?? ""));
        return true;
      }) as typeof process.kill;

      const rendered = await renderForTest(<FullscreenBridge />, {
        width: WIDTH,
        height: HEIGHT,
        exitOnCtrlC: false,
        kittyKeyboard: true,
      });
      await rendered.renderOnce();
      store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
      await rendered.flush();
      if (typeof key === "string") {
        rendered.mockInput.pressKey(key);
      } else {
        rendered.mockInput.pressKey(key.name, key);
      }
      await settleKeypress(rendered.flush);

      process.kill = originalKill;
      rendered.renderer.destroy();
      store.setPrompt(null);

      expect(signals).toEqual([]);
    }
  });

  it("space inserts a literal space rather than being dropped", async () => {
    // This keyboard library reports space as `name: "space"`, not the literal
    // character — every other printable key's name already is the character
    // it types, which is what made this one easy to miss.
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();
    for (const key of ["h", "i"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    mockInput.pressKey(" ");
    await settleKeypress(flush);
    for (const key of ["t", "h", "e", "r", "e"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    const frame = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("hi there");
  });

  it("left and right arrows move the caret, so mid-word insertion lands correctly", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();
    for (const key of ["c", "a", "t"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    // Caret is after "cat"; two lefts put it between "c" and "a".
    mockInput.pressKey("ARROW_LEFT");
    await settleKeypress(flush);
    mockInput.pressKey("ARROW_LEFT");
    await settleKeypress(flush);
    mockInput.pressKey("h");
    await settleKeypress(flush);
    const frame = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("chat");
  });

  it("undoes a typed word and shift-selects so the next key replaces it", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();
    for (const key of ["c", "a", "t"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    mockInput.pressKey("z", { ctrl: true });
    await settleKeypress(flush);
    expect(captureCharFrame()).not.toContain("cat");

    for (const key of ["c", "a", "t"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    mockInput.pressKey("ARROW_LEFT", { shift: true });
    await settleKeypress(flush);
    mockInput.pressKey("ARROW_LEFT", { shift: true });
    await settleKeypress(flush);
    mockInput.pressKey("ARROW_LEFT", { shift: true });
    await settleKeypress(flush);
    mockInput.pressKey("x");
    await settleKeypress(flush);
    const frame = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("x");
    expect(frame).not.toContain("cat");
  });

  it("option+Backspace (reported as meta) deletes the previous word", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();
    for (const key of ["h", "e", "l", "l", "o", " ", "w", "o", "r", "l", "d"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    mockInput.pressKey("BACKSPACE", { meta: true });
    await settleKeypress(flush);
    const frame = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("hello");
    expect(frame).not.toContain("world");
  });

  it("Ctrl+Backspace also deletes the previous word", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await flush();
    for (const key of ["f", "o", "o", " ", "b", "a", "r"]) {
      mockInput.pressKey(key);
      await settleKeypress(flush);
    }
    mockInput.pressKey("BACKSPACE", { ctrl: true });
    await settleKeypress(flush);
    const frame = captureCharFrame();
    renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("foo");
    expect(frame).not.toContain("bar");
  });
  it("shows the real answer when a response completes without streaming a chunk", async () => {
    const text = await frame(() => {
      store.printOutput({
        type: "log",
        message: { kind: "agent", markdown: "I'm doing well, thanks for asking!" },
        timestamp: new Date(),
      });
    });
    expect(text).toContain("I'm doing well, thanks for asking!");
    expect(text).not.toContain("[object Object]");
  });

  it("renders structured notices without object coercion", async () => {
    const text = await frame(() => {
      store.printOutput({
        type: "log",
        message: { kind: "notice", tone: "info", text: "Account ready" },
        timestamp: new Date(),
      });
    });
    expect(text).toContain("Account ready");
    expect(text).not.toContain("[object Object]");
  });
  /** Types a literal string into a live composer, one real keypress each. */
  async function typeInto(
    mockInput: { pressKey: (key: string, mods?: object) => void },
    flush: () => Promise<void>,
    text: string,
  ): Promise<void> {
    for (const character of text) {
      mockInput.pressKey(character);
      await settleKeypress(flush);
    }
  }

  async function liveComposer() {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    await rendered.flush();
    return rendered;
  }

  it("suggests file paths while typing an @ mention and accepts one with Tab", async () => {
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "@package");
    // The scan is debounced and walks the filesystem, so wait for its result on screen.
    expect(await frameWhen(rendered, (frame) => frame.includes("@package.json"))).toContain(
      "@package.json",
    );

    rendered.mockInput.pressKey("TAB");
    await settleKeypress(rendered.flush);
    const accepted = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);

    // Accepting edits the composer rather than submitting: a path is not a
    // command, so there is nothing to run.
    expect(accepted).toContain("package.json");
  });

  it("does not open the file menu for an @ inside a word", async () => {
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "mail me@package");
    await settleKeypress(rendered.flush);
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);

    // An email address must not turn the picker on.
    expect(frame).toContain("me@package");
    expect(frame).not.toContain("@package.json");
  });

  it("types capital letters as capitals", async () => {
    // `key.name` is lowercased for a shifted letter — "X" arrives as
    // `name: "x"` with `shift: true` — so a composer built on `name` types
    // everything in lower case. `sequence` carries the real character.
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "Hello World");
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("Hello World");
  });

  it("keeps multi-code-point graphemes and pasted text", async () => {
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("👨‍👩‍👧‍👦");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("e\u0301");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("👨‍👩‍👧‍👦e\u0301");
    rendered.renderer.destroy();
    store.setPrompt(null);
  });

  it("Cmd+Left and Cmd+Right jump to the line edges", async () => {
    // macOS: Cmd is `super`, and it means line-edge, not word. Carrying it
    // separately from `option` is what makes the two distinguishable at all.
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "hello world");

    rendered.mockInput.pressKey("ARROW_LEFT", { super: true } as never);
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("X");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("Xhello world");

    rendered.mockInput.pressKey("ARROW_RIGHT", { super: true } as never);
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("!");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("Xhello world!");
  });

  it("Option+Left moves by word, which must differ from Cmd+Left", async () => {
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "hello world");
    rendered.mockInput.pressKey("ARROW_LEFT", { meta: true } as never);
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("X");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("hello Xworld");
    // The distinction that was broken: a word jump is not a line jump.
    expect(frame).not.toContain("Xhello");
  });

  it("Home, End, Ctrl+A and Ctrl+E reach the line edges too", async () => {
    // These matter because many macOS terminals never forward Cmd at all, so
    // the line-edge motions need a binding that does not depend on it.
    const rendered = await liveComposer();
    await typeInto(rendered.mockInput, rendered.flush, "abc");

    rendered.mockInput.pressKey("HOME");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("1");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("END");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("9");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("1abc9");

    rendered.mockInput.pressKey("a", { ctrl: true });
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("A");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("e", { ctrl: true });
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("Z");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("A1abc9Z");
  });

  it("does not insert text for an unbound Ctrl chord", async () => {
    // Ctrl chords arrive as control codes — Ctrl+J is "\n", Ctrl+B is
    // "\u0002" — which the one-printable-code-point test excludes without
    // needing to know their names. The composer stays empty and shows its
    // placeholder.
    //
    // Cmd+letter is deliberately not asserted here: outside the kitty keyboard
    // protocol there is no escape sequence that can carry Cmd on a plain
    // letter, so it arrives as the bare character or not at all, and no
    // application can tell it apart from ordinary typing. Cmd is only
    // observable on keys with a CSI form, which is why the Cmd+Arrow test
    // above is the one that can prove that path.
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("j", { ctrl: true });
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("b", { ctrl: true });
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("Ask anything");
  });
  it("auto-appends a space when ! is typed on an empty composer", async () => {
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("!");
    await settleKeypress(rendered.flush);
    const frame = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frame).toContain("! ");
  });
  it("renders no ANSI escape codes, whatever styling the producer applied", async () => {
    // The presentation service styles strings with chalk before they reach the
    // store. Those escapes are terminal instructions, not characters: rendered
    // into a composited frame they occupy cells and the terminal eats the ones
    // that follow, which is what turned "Reasoning" into "easoning".
    const text = await frame(() => {
      store.printOutput({
        type: "log",
        message: chalk.dim(chalk.italic("Reasoning · 7.2s · ctrl+r to expand")),
        timestamp: new Date(),
      });
      store.printOutput({
        type: "streamContent",
        message: chalk.bold("A styled answer") + " and " + chalk.hex("#00D7FF")("a coloured tail"),
        timestamp: new Date(),
      });
    });

    // Nothing that came out of chalk survives as a literal escape.
    expect(text).not.toContain("\u001b[");
    expect(text).not.toContain("\u001b");
    // And the words themselves are intact — stripping must not eat characters.
    expect(text).toContain("Reasoning · 7.2s · ctrl+r to expand");
    expect(text).toContain("A styled answer and a coloured tail");
  });

  it("formats semantic streamed Markdown only inside the painter", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    updateForTest(() => {
      store.appendStream("response", "**bold start** ");
      store.appendStream("response", "dim finish");
    });
    const text = await frameWhen(rendered, (candidate) => candidate.includes("dim finish"));
    rendered.renderer.destroy();
    expect(text).not.toContain("\u001b");
    expect(text).toContain("bold start dim finish");
  });

  it("paces a streamed burst in over several frames, and shows a finished turn whole", async () => {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setStreamPacing(true);
    try {
      const burst = `${"the model sent this whole paragraph in a single chunk ".repeat(4)}END`;
      updateForTest(() => {
        store.appendStream("response", burst);
      });
      await rendered.flush();
      expect(rendered.captureCharFrame()).not.toContain("END");
      expect(await frameWhen(rendered, (candidate) => candidate.includes("END"))).toContain("END");

      updateForTest(() => {
        store.appendStream("response", " and then a tail FIN");
        store.finalizeStream();
        store.flushOutputBatchNow();
      });
      await rendered.flush();
      expect(rendered.captureCharFrame()).toContain("FIN");
    } finally {
      store.setStreamPacing(false);
      rendered.renderer.destroy();
    }
  });
  it("keeps the indicator visible while the model is reasoning", async () => {
    // Reasoning is the model working with nothing yet to show, which is when an
    // indicator earns its place most. It was excluded from the running set, so
    // the loader vanished the moment thinking began.
    const text = await frame(() => {
      store.setActivity({ phase: "thinking", agentName: "jazz" });
    });
    const rows = text.split("\n").filter((row) => row.length > 0);
    const composerIndex = rows.findIndex((row) => row.includes("Ask anything"));
    expect(composerIndex).toBeGreaterThan(1);
    // Band padding, then the quiet row, then the live band's indicator.
    expect(rows[composerIndex - 2]?.trim()).toBe("");
    const waitingRow = rows[composerIndex - 3] ?? "";
    expect(waitingRow.trim().length).toBeGreaterThan(0);
  });

  it("Ctrl+R expands the last collapsed reasoning", async () => {
    const rendered = await liveComposer();
    // A collapsed reasoning block, exactly as collapseEphemeral records one.
    const regionId = store.openEphemeral("reasoning", "Reasoning", 8);
    store.collapseEphemeral(regionId, {
      line: "Reasoning · 3.2s · ctrl+r to expand",
      fullText: "the full chain of thought",
      durationMs: 3_200,
    });
    store.settleTurnThought();
    store.flushOutputBatchNow();
    await rendered.flush();

    rendered.mockInput.pressKey("\x12");
    await settleKeypress(rendered.flush);
    store.flushOutputBatchNow();
    await rendered.flush();

    const frameText = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frameText).toContain("the full chain of thought");
  });

  it("Ctrl+R expands reasoning above the answer, not under it", async () => {
    const rendered = await liveComposer();
    const regionId = store.openEphemeral("reasoning", "Reasoning", 8);
    store.collapseEphemeral(regionId, {
      line: "Reasoning · 1.0s · ctrl+r to expand",
      fullText: "thought that belongs first",
      durationMs: 1_000,
    });
    // The answer's first text settles what the turn thought, just above it.
    store.settleTurnThought();
    store.printOutput({
      type: "streamContent",
      message: "the spoken answer",
      timestamp: new Date(),
    });
    store.flushOutputBatchNow();
    await rendered.flush();

    rendered.mockInput.pressKey("r", { ctrl: true });
    await settleKeypress(rendered.flush);
    await rendered.flush();

    const frameText = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    const thoughtAt = frameText.indexOf("thought that belongs first");
    const answerAt = frameText.indexOf("the spoken answer");
    expect(thoughtAt).toBeGreaterThan(-1);
    expect(answerAt).toBeGreaterThan(-1);
    expect(thoughtAt).toBeLessThan(answerAt);
  });

  it("Ctrl+R expands even while a live reasoning panel is still open", async () => {
    const rendered = await liveComposer();
    const collapsed = store.openEphemeral("reasoning", "Reasoning", 8);
    store.collapseEphemeral(collapsed, {
      line: "Reasoning · 1.0s · ctrl+r to expand",
      fullText: "the earlier thought",
      durationMs: 1_000,
    });
    store.settleTurnThought();
    store.openEphemeral("reasoning", "Reasoning", 8);
    store.flushOutputBatchNow();
    await rendered.flush();

    rendered.mockInput.pressKey("r", { ctrl: true });
    await settleKeypress(rendered.flush);
    await rendered.flush();

    const frameText = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.collapseAllEphemeral();
    store.setPrompt(null);
    expect(frameText).toContain("the earlier thought");
  });

  it("Ctrl+R says so when there is nothing to expand", async () => {
    store.collapseAllEphemeral();
    store.clearOutputs();
    const rendered = await liveComposer();
    rendered.mockInput.pressKey("r", { ctrl: true });
    await settleKeypress(rendered.flush);
    store.flushOutputBatchNow();
    await rendered.flush();

    const frameText = rendered.captureCharFrame();
    rendered.renderer.destroy();
    store.setPrompt(null);
    expect(frameText).toContain("No collapsed reasoning to expand.");
  });
  /**
   * These drive the *real* producers rather than hand-written payloads.
   *
   * Every regression this file was written to catch got through anyway, and all
   * of them for one reason: the assertions fed shapes production never sends. A
   * receipt test passed a plain string where the activity reducer sends an Ink
   * node carrying no text at all, so the transcript was blank for every settled
   * tool call while the test stayed green. Forcing `chalk.level` was necessary
   * but not sufficient — the payload has to come from the code that builds it.
   */
  describe("driven by the real producers", () => {
    const ESC = String.fromCharCode(27);

    /** A tool that starts and settles, exactly as the reducer records one. */
    function runToolThroughReducer(): void {
      const accumulator = createAccumulator("cassandra");
      for (const event of [
        {
          type: "tool_execution_start" as const,
          toolName: "gmail_search",
          toolCallId: "call-1",
          arguments: { query: "is:unread newer_than:7d" },
        },
        {
          type: "tool_execution_complete" as const,
          toolCallId: "call-1",
          result: "4 flagged of 26",
          summary: "4 flagged of 26",
          durationMs: 1_900,
          success: true,
        },
      ]) {
        const { outputs } = reduceEvent(accumulator, event);
        for (const entry of outputs) {
          store.printOutput(entry);
        }
      }
    }

    it("renders a settled tool call as a receipt", async () => {
      const text = await frame(runToolThroughReducer);
      // The reducer puts the receipt in `meta.toolReceipt` and leaves `message`
      // as an Ink node, so this only passes if the receipt is read before
      // anything consults the entry's text.
      expect(text).toContain("gmail");
      expect(text).toContain("4 flagged of 26");
    });

    it("shows the args used and the outcome, never the output itself", async () => {
      const text = await frame(() => {
        const accumulator = createAccumulator("cassandra");
        const result = JSON.stringify({
          formatted:
            "Here're the files and directories up to 2 levels deep in /, excluding hidden items:\n/notes.txt\t(1.2KB)",
          outcome: { kind: "directory", path: "/", entries: [{ name: "notes.txt" }] },
        });
        for (const event of [
          {
            type: "tool_execution_start" as const,
            toolName: "view_memory",
            toolCallId: "call-mem",
            arguments: { path: "" },
          },
          {
            type: "tool_execution_complete" as const,
            toolCallId: "call-mem",
            result,
            durationMs: 40,
            success: true,
          },
        ]) {
          const { outputs } = reduceEvent(accumulator, event);
          for (const entry of outputs) {
            store.printOutput(entry);
          }
        }
      });
      expect(text).toContain("view_memory");
      expect(text).toContain("view_memory  /  1 entry");
      expect(text).toContain("1 entry");
      expect(text).not.toContain("Here're the files");
    });

    it("leaves no escape sequence in a frame built from formatted markdown", async () => {
      const markdown = markdownToAnsi(
        "Docs at https://example.com/deep/path and [the guide](https://example.com/guide).",
        { width: 80, syntax: "rendered" },
      );
      // Proves the producer really does style its output, so a clean frame below
      // means the transcript stripped it rather than that there was nothing to
      // strip.
      expect(markdown).toContain(ESC);

      const text = await frame(() => {
        store.printOutput({ type: "streamContent", message: markdown, timestamp: new Date() });
      });
      expect(text).not.toContain(ESC);
      // An OSC 8 hyperlink wraps the label around the target. Stripping only
      // CSI left the sequence painted as cells and the bare URL beside it.
      expect(text).toContain("the guide");
      expect(text).not.toContain("example.com/guide");
    });

    it("shows live reasoning while the region is open", async () => {
      const text = await frame(() => {
        const region = store.openEphemeral("reasoning", "Reasoning", 8);
        store.appendEphemeral(region, "weighing the two calendars");
      });
      expect(text).toContain("weighing the two calendars");
    });

    it("shows a delegated subagent as a lane while it runs", async () => {
      const text = await frame(() => {
        const region = store.openEphemeral("subagent", "travel-scout", 12);
        store.appendEphemeral(region, "checking whether the Basel dates moved");
      });
      expect(text).toContain("travel-scout");
      expect(text).toContain("Basel");
    });

    it("keeps a multi-line entry on separate rows", async () => {
      const text = await frame(() => {
        store.printOutput({
          type: "log",
          message: "first line here\nsecond line here",
          timestamp: new Date(),
        });
      });
      console.log(text);
      const rows = text.split("\n");
      const first = rows.findIndex((row) => row.includes("first line here"));
      const second = rows.findIndex((row) => row.includes("second line here"));
      expect(first).toBeGreaterThan(-1);
      // A newline is a hard break. Flowed together as whitespace, the second
      // half landed inside the first row after a literal newline and was cut
      // off at it.
      expect(second).toBe(first + 1);
    });
  });
});

describe("fullscreen bridge sub-agents", () => {
  beforeEach(() => {
    resetStoreSlices();
    store.setChatBusy(true);
    store.setChatBusy(false);
  });

  async function mountBusyChat(): Promise<Awaited<ReturnType<typeof renderForTest>>> {
    const rendered = await renderForTest(<FullscreenBridge />, { width: WIDTH, height: HEIGHT });
    await rendered.renderOnce();
    store.setPrompt({ type: "chat", message: "", resolve: () => undefined });
    store.setChatBusy(true);
    store.setPrompt(null);
    await rendered.flush();
    return rendered;
  }

  it("lists the turn's sub-agents under the composer", async () => {
    const rendered = await mountBusyChat();
    const haiku = store.openEphemeral("subagent", "Sudoku race: Haiku", 12, {
      task: "Solve it fast",
      acceptsMessages: true,
    });
    store.openEphemeral("subagent", "Sudoku race: Opus", 12, {
      task: "Solve it well",
      acceptsMessages: true,
    });
    store.appendEphemeral(haiku, "checking row 3", "response");
    await settleKeypress(rendered.flush);

    const text = rendered.captureCharFrame();
    expect(text).toContain("2 subagents running");
    expect(text).toContain("down to manage");
    expect(text).toContain("Sudoku race: Haiku");
    expect(text).toContain("checking row 3");
    expect(text).toContain("Sudoku race: Opus");
    rendered.renderer.destroy();
  });

  it("opens a sub-agent with down and enter, steers it, and goes back with esc", async () => {
    const rendered = await mountBusyChat();
    store.printOutput({ type: "log", message: "MAIN CONVERSATION", timestamp: new Date() });
    const solver = store.openEphemeral("subagent", "Solver", 12, {
      task: "Solve the board in board.txt",
      acceptsMessages: true,
    });
    store.recordSubagentToolStart(solver, {
      toolCallId: "call-1",
      name: "read_file",
      args: "board.txt",
    });
    store.appendEphemeral(solver, "Box six is the last one left", "response");
    store.flushOutputBatchNow();
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("MAIN CONVERSATION");

    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("enter to open");

    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    const opened = rendered.captureCharFrame();
    expect(opened).not.toContain("MAIN CONVERSATION");
    expect(opened).toContain("Solve the board in board.txt");
    expect(opened).toContain("read_file");
    expect(opened).toContain("Box six is the last one left");
    expect(opened).toContain("Message Solver");
    expect(opened).toContain("esc back to main");

    for (const character of "try 7") {
      rendered.mockInput.pressKey(character);
    }
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);
    expect(store.takeSubagentMessage(solver)).toBe("try 7");
    expect(store.getMessageQueueSnapshot()).toEqual([]);
    expect(rendered.captureCharFrame()).toContain("try 7");

    rendered.mockInput.pressKey("ESCAPE");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).toContain("MAIN CONVERSATION");
    rendered.renderer.destroy();
  });

  it("keeps the draft and says why when the open sub-agent has already finished", async () => {
    const rendered = await mountBusyChat();
    const solver = store.openEphemeral("subagent", "Solver", 12, {
      task: "Solve it",
      acceptsMessages: true,
    });
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    store.collapseEphemeral(solver, { durationMs: 10 });
    await settleKeypress(rendered.flush);
    for (const character of "late") {
      rendered.mockInput.pressKey(character);
    }
    await settleKeypress(rendered.flush);
    rendered.mockInput.pressKey("RETURN");
    await settleKeypress(rendered.flush);

    const text = rendered.captureCharFrame();
    expect(text).toContain("Solver has finished; message not sent");
    expect(text).toContain("late");
    rendered.renderer.destroy();
  });

  it("leaves down alone when there is nothing delegated", async () => {
    const rendered = await mountBusyChat();
    rendered.mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(rendered.flush);
    expect(rendered.captureCharFrame()).not.toContain("enter to open");
    rendered.renderer.destroy();
  });
});

describe("fullscreen bridge theme picker", () => {
  beforeEach(() => {
    resetStoreSlices();
    applyTheme("jazz:dark");
  });
  afterAll(() => {
    applyTheme("jazz:dark");
  });

  it("previews the highlighted theme across the frame and reverts on esc", async () => {
    const { renderer, renderOnce, flush, mockInput, captureCharFrame } = await renderForTest(
      <FullscreenBridge />,
      { width: WIDTH, height: HEIGHT },
    );
    await renderOnce();
    const committedPrimary = THEME.primary;
    let chosen: Promise<string | undefined> = Promise.resolve("never opened");
    updateForTest(() => {
      chosen = pickThemeInteractively();
    });
    await flush();
    const opened = captureCharFrame();

    mockInput.pressKey("ARROW_DOWN");
    await settleKeypress(flush);
    const previewedPrimary = THEME.primary;

    mockInput.pressKey("ESCAPE");
    await settleKeypress(flush);
    const answer = await chosen;
    renderer.destroy();

    expect(opened).toContain("Theme");
    expect(opened).toContain("current");
    expect(previewedPrimary).not.toBe(committedPrimary);
    expect(THEME.primary).toBe(committedPrimary);
    expect(answer).toBeUndefined();
  });

  it("switches to the light list with the right arrow and resolves it on enter", async () => {
    const { renderer, renderOnce, flush, mockInput } = await renderForTest(<FullscreenBridge />, {
      width: WIDTH,
      height: HEIGHT,
    });
    await renderOnce();
    let chosen: Promise<string | undefined> = Promise.resolve("never opened");
    updateForTest(() => {
      chosen = pickThemeInteractively();
    });
    await flush();
    mockInput.pressKey("ARROW_RIGHT");
    await settleKeypress(flush);
    mockInput.pressKey("RETURN");
    await settleKeypress(flush);
    const answer = await chosen;
    renderer.destroy();
    expect(answer).toBe("jazz:light");
  });
});

describe("keyedPromptHints", () => {
  it("returns one hint per action and leaves out the masked credential label", () => {
    expect(
      keyedPromptHints(
        "OAuth credential: ••••••••  [r]efresh token · [e]dit account · [c]opy credential",
      ),
    ).toEqual(["[r]efresh token", "[e]dit account", "[c]opy credential"]);
    expect(keyedPromptHints("Anthropic: ••••••••  [e]dit · [c]opy")).toEqual(["[e]dit", "[c]opy"]);
  });

  it("splits a comma-separated message that has no masked label", () => {
    expect(keyedPromptHints("Press i to install, n to skip")).toEqual([
      "Press i to install",
      "n to skip",
    ]);
  });
});
