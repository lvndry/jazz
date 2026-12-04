/**
 * Ink implementation of PresentationService: `InkStreamingRenderer` turns
 * StreamEvents into activity state + output entries pushed to the Ink store,
 * and `InkPresentationService` wires it up as the primary rendering path when
 * the Ink UI is active. See cli-renderer.ts for the non-Ink fallback path.
 */

import { logDebug, logInfo, logWarning } from "@jazz/adapters/logger";
import {
  addFailedAttemptReceipt,
  computeRetryWaste,
  createRetryWasteTally,
} from "@jazz/core/agent/metrics/failed-attempts";
import type { CacheMissReason } from "@jazz/core/agent/metrics/prompt-cache";
import { DEFAULT_DISPLAY_CONFIG } from "@jazz/core/agent/types";
import { isZeroCostLocalModel } from "@jazz/core/constants/local-providers";
import { AgentConfigServiceTag } from "@jazz/core/interfaces/agent-config";
import {
  NotificationServiceTag,
  type NotificationService,
} from "@jazz/core/interfaces/notification";
import { PresentationServiceTag } from "@jazz/core/interfaces/presentation";
import type {
  EphemeralRegionCollapse,
  EphemeralRegionKind,
  EphemeralRegionOptions,
  FilePickerRequest,
  PresentationService,
  StreamingRenderer,
  StreamingRendererConfig,
  StreamTarget,
  SecretInputOutcome,
  SecretInputRequest,
  UserInputOutcome,
  UserInputRequest,
} from "@jazz/core/interfaces/presentation";
import type { LlmRetryNotice } from "@jazz/core/interfaces/presentation";
import { resolveDisplayConfig } from "@jazz/core/presentation/display-config";
import { redactionPlaceholder } from "@jazz/core/secrets/secret-names";
import type { DisplayConfig } from "@jazz/core/types/output";
import type { StreamEvent } from "@jazz/core/types/streaming";
import type { ApprovalOutcome, ApprovalRequest } from "@jazz/core/types/tools";
import { toError } from "@jazz/core/utils/errors";
import { isHttpApprovalTool } from "@jazz/core/utils/http-approval";
import { getModelsDevMetadata, getModelsDevMetadataSync } from "@jazz/core/utils/models-dev";
import { reportProgramStatus } from "@jazz/core/utils/program-status";
import { extractCommandApprovalKey } from "@jazz/core/utils/shell";
import { formatCompactCount } from "@jazz/core/utils/string";
import {
  expandableToolResultPayload,
  fileMutationDiffText,
  isDiffReceiptTool,
} from "@jazz/core/utils/tool-formatter";
import { computeUsageCostUSD, type UsageCostPricing } from "@jazz/core/utils/usage-cost";
import chalk from "chalk";
import { Effect, Layer, Option } from "effect";
import type { ActivityState } from "@/cli/ui/activity-state";
import { approvalAccount, approvalFacts } from "@/cli/ui/models/approval";
import {
  interruptSummary,
  type InterruptSummary,
  type ReceiptFacts,
} from "@/cli/ui/models/interrupt";
import { retryLine, retryRecoveredLine } from "@/cli/ui/models/retry";
import { terminalCellWidth } from "@/cli/ui/text/terminal-cells";
import { errorTypeOf } from "@/cli/utils/error-type";
import { APPROVE_AND_SWITCH_TO_YOLO } from "../chat/approval-mode";
import { contentFromOutput } from "../ui/document";
import { getGlyphs } from "../ui/glyphs";
import { markdownToAnsi } from "../ui/markdown/ansi";
import { commandOutputPreview, commandResultText } from "../ui/models/receipt";
import { store } from "../ui/store";
import type { SubagentChannel } from "../ui/subagent-runs";
import { formatCost } from "../ui/text/format";
import { PADDING_BUDGET } from "../ui/theme";
import { CHALK_THEME } from "../ui/theme";
import { separatorLine, stripAnsiCodes } from "../utils/string-utils";
import { createAccumulator, reduceEvent } from "./activity-reducer";
import {
  formatToolArguments,
  formatToolDisplayName,
  formatToolExecutionCompleteEffect,
  formatToolExecutionErrorEffect,
  formatToolExecutionStartEffect,
  formatToolResult,
  formatToolsDetectedEffect,
} from "./format-utils";
import { getTerminalWidth } from "./markdown-formatter";
import { isInsideOpenStructure } from "./markdown-split";
import {
  addStep,
  cacheStepFields,
  EMPTY_TURN,
  formatStepBreakdown,
  formatTurnReceipt,
  type StepStats,
  type TurnTotals,
} from "./turn-receipt";

/** Last-N-lines cap for a live sub-agent panel. */
const SUBAGENT_PANEL_LINES = 12;

function echoUserTurn(text: string): void {
  store.printOutput({
    type: "user",
    message: text,
    timestamp: new Date(),
  });
}

function formatSubagentCollapseLine(label: string, outcome: EphemeralRegionCollapse): string {
  const glyphs = getGlyphs();
  if (outcome.status === "completed") {
    const seconds = (outcome.durationMs / 1000).toFixed(1);
    const parts = [`${label} completed`, `${seconds}s`];
    if (outcome.totalTokens !== undefined) {
      parts.push(`${formatCompactCount(outcome.totalTokens)} tok`);
    }
    if (outcome.costUSD !== undefined) {
      parts.push(formatCost(outcome.costUSD));
    }
    return chalk.dim(chalk.italic(`${glyphs.success} ${parts.join(" · ")}`));
  }
  const verb = outcome.status === "failed" ? "failed" : "interrupted";
  return chalk.dim(chalk.italic(`${glyphs.error} ${label} ${verb}`));
}

/**
 * Bridges the pure activity reducer with Ink's rendering system.
 *
 * Receives `StreamEvent`s from the agent runtime, runs them through
 * `reduceEvent()` to get UI state + output side-effects, then pushes
 * those into the Ink store.
 *
 * **Throttling**: High-frequency events (text_chunk, thinking_chunk) are
 * throttled to one React re-render per `UPDATE_THROTTLE_MS` to keep CPU
 * usage reasonable. Infrequent events (tool start/complete) bypass the
 * throttle so spinners appear immediately.
 *
 * **Tail-cap**: During streaming, `formatActivityText` formats the full
 * accumulated raw text and returns only the last N lines (where N fits the
 * terminal height) as `activity.text` for the live area. No content is
 * flushed to Static during streaming — the live area stays within the
 * terminal height at all times.
 *
 * **Formatting**: Always uses stateless `formatMarkdown()` — the same code
 * path for both streaming and completion. This eliminates format mismatches
 * that caused truncation bugs with progressive (stateful) formatting.
 *
 * **Completion**: The full authoritative response (`event.response.content`)
 * is printed to Static as a single entry so it becomes fully scrollable.
 */

/**
 * Markdown as Ink shows it: the same shared parser and colours as fullscreen, laid out
 * unwrapped. Ink's own `<Text wrap>` re-flows a settled entry live, including on a terminal
 * resize; pre-wrapping here would freeze it at whatever width it first drew at instead.
 */
function formatMarkdownForDisplay(text: string, mode: DisplayConfig["mode"]): string {
  if (mode !== "rendered" && mode !== "hybrid") {
    return text;
  }
  const width = Math.max(1, getTerminalWidth() - PADDING_BUDGET);
  return markdownToAnsi(text, { width, syntax: mode, wrapProse: false });
}

/**
 * One buffered streaming delta. Either targets the global scrollback pending
 * buffer (via `store.appendStream`) or a specific ephemeral region (via
 * `store.appendEphemeral`). The flush coalesces consecutive entries with
 * the same target.
 */
type BufferedStreamDelta =
  | { readonly target: "stream"; readonly kind: "response" | "reasoning"; readonly delta: string }
  | {
      readonly target: "ephemeral";
      readonly regionId: string;
      readonly delta: string;
      /** Which part of a sub-agent's output this is. Defaults to prose. */
      readonly channel?: SubagentChannel;
    };

function sameBufferTarget(left: BufferedStreamDelta, right: BufferedStreamDelta): boolean {
  if (left.target !== right.target) {
    return false;
  }
  if (left.target === "stream" && right.target === "stream") {
    return left.kind === right.kind;
  }
  if (left.target === "ephemeral" && right.target === "ephemeral") {
    return left.regionId === right.regionId && left.channel === right.channel;
  }
  return false;
}

export class InkStreamingRenderer implements StreamingRenderer {
  private readonly acc;
  /** Timestamp of the last activity state push to the store. */
  private lastUpdateTime: number = 0;
  /** Most recent activity state waiting to be flushed by the throttle timer. */
  private pendingActivity: ActivityState | null = null;
  /** Timer handle for the throttled activity update. */
  private updateTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private readonly updateThrottleMs: number;

  /** Cumulative chars of stream text already pushed into store.appendStream. */
  private seenLength = 0;
  /** True if any text delta was emitted in the current round (for handleComplete fallback). */
  private hasStreamedText = false;
  /** Steps of the turn so far; closed into one receipt when the model stops calling tools. */
  private turn: TurnTotals = EMPTY_TURN;
  /** Failed attempts since the last step; attached to the step that finally succeeds. */
  private pendingRetries = createRetryWasteTally();
  /** Why the request now streaming differs from the previous one in what providers cache. */
  private pendingCacheReason: CacheMissReason | undefined;

  /**
   * Active reasoning ephemeral region id (null if none open). Reasoning is
   * routed through a bounded live panel separate from scrollback so the
   * user-facing response stream never has to share a buffer with planning text.
   */
  private reasoningRegionId: string | null = null;
  /** Cumulative reasoning text for the active region — used as expand-on-Ctrl-R payload. */
  private reasoningFullText = "";
  /** Wall-clock start of the current reasoning region. */
  private reasoningStartedAt = 0;

  private static readonly MIN_REASONING_PANEL_LINES = 8;
  private static readonly MAX_REASONING_PANEL_LINES = 24;

  /**
   * Reasoning panel height adapts to the terminal: roughly a quarter of the
   * rows, clamped so short terminals still get a useful window and tall ones
   * don't drown the transcript in live planning text.
   */
  private static reasoningPanelLines(): number {
    const rows = process.stdout.rows ?? 24;
    return Math.min(
      InkStreamingRenderer.MAX_REASONING_PANEL_LINES,
      Math.max(InkStreamingRenderer.MIN_REASONING_PANEL_LINES, Math.floor(rows / 4)),
    );
  }

  /**
   * Buffered streaming deltas, flushed at `textBufferMs` cadence. Without
   * buffering, every token (~60–80/sec) triggers a React re-render of the
   * live area; with it the live area updates at the buffer cadence
   * (e.g. ~12 fps at 80ms), giving a "line-by-line" feel similar to
   * claude.ai instead of a frantic chunk-by-chunk one.
   *
   * Stored as a discriminated-union in-order array so deltas keep their
   * arrival order at flush time AND we can route to either the global
   * scrollback `appendStream` (main agent's response) or to a specific
   * ephemeral region's `appendEphemeral` (reasoning panel, sub-agent panel).
   */
  private streamBuffer: BufferedStreamDelta[] = [];
  private streamFlushTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private readonly textBufferMs: number;

  /** Default buffer cadence — visible "live typing" without burning CPU. */
  private static readonly DEFAULT_TEXT_BUFFER_MS = 80;

  /**
   * Cumulative response text seen this turn — used to detect whether the
   * stream is currently "inside" an open markdown structure (code fence,
   * table). When it is, the next live-area flush is deferred so partial
   * tables and code blocks don't render with shifting column widths or
   * recoloring. Reset on text_start / complete / reset / flush.
   */
  private cumulativeResponseText = "";

  /**
   * Wall-clock when adaptive deferral started for the current run of buffered
   * deltas. Capped at MAX_ADAPTIVE_WAIT_MS so a long fenceless code block
   * doesn't make the live area silent for many seconds.
   */
  private adaptiveDeferStartedAt: number | null = null;

  /** Max time to defer the live-area flush while inside an open structure. */
  private static readonly MAX_ADAPTIVE_WAIT_MS = 2000;

  private readonly documentLease = store.captureDocumentLease();

  constructor(
    agentName: string,
    private readonly showMetrics: boolean,
    private readonly displayConfig: DisplayConfig,
    streamingConfig?: { textBufferMs?: number },
    throttleMs?: number,
    private readonly streamTarget: StreamTarget = { kind: "scrollback" },
  ) {
    this.updateThrottleMs = throttleMs ?? 60;
    this.textBufferMs =
      streamingConfig?.textBufferMs ?? InkStreamingRenderer.DEFAULT_TEXT_BUFFER_MS;
    this.acc = createAccumulator(agentName);
    if (this.streamTarget.kind === "scrollback") {
      store.setCollapseReasoning(displayConfig.collapseReasoning !== false);
    }
  }

  /** Retire timers and retained input without publishing into a replacement conversation. */
  private discardStaleWork(): void {
    if (this.updateTimeoutId !== null) {
      clearTimeout(this.updateTimeoutId);
    }
    if (this.streamFlushTimeoutId !== null) {
      clearTimeout(this.streamFlushTimeoutId);
    }
    this.updateTimeoutId = null;
    this.streamFlushTimeoutId = null;
    this.pendingActivity = null;
    this.streamBuffer = [];
    this.cumulativeResponseText = "";
    this.reasoningFullText = "";
  }

  /**
   * Dispatch a buffered delta to its target — `appendStream` for scrollback
   * or `appendEphemeral` for a panel region.
   */
  private dispatchBufferedDelta(entry: BufferedStreamDelta): void {
    if (!this.documentLease()) {
      return;
    }
    if (entry.target === "stream") {
      store.appendStream(entry.kind, entry.delta);
    } else {
      store.appendEphemeral(entry.regionId, entry.delta, entry.channel);
    }
  }

  /**
   * Append a streaming delta to the in-memory buffer. Schedules a flush
   * within `textBufferMs` if one isn't already pending. With
   * `textBufferMs: 0` the delta flushes synchronously, matching the
   * pre-buffering behavior for callers that opt out.
   */
  private bufferStreamDelta(entry: BufferedStreamDelta): void {
    if (entry.delta.length === 0) {
      return;
    }
    if (this.textBufferMs <= 0) {
      this.dispatchBufferedDelta(entry);
      return;
    }

    // Track cumulative response text for adaptive structure-aware buffering
    // (#218). Only the main agent's response stream feeds the heuristic —
    // ephemeral panels (reasoning, sub-agent) render in bounded regions
    // where partial table/code rendering doesn't cause shifting layout.
    if (entry.target === "stream" && entry.kind === "response") {
      this.cumulativeResponseText += entry.delta;
    }

    this.streamBuffer.push(entry);
    if (this.streamFlushTimeoutId !== null) {
      return;
    }

    this.scheduleBufferFlush(this.textBufferMs);
  }

  /**
   * Render a sub-agent's tool activity as compact plain-text lines in its
   * bounded ephemeral panel so the region's last-N-lines cap crops them the
   * same way it crops reasoning, instead of growing unbounded in scrollback.
   * `tools_detected` is dropped as redundant with the per-tool start lines.
   */
  private appendToolActivityToEphemeral(
    event: StreamEvent,
    regionId: string,
    completedToolName: string | undefined,
  ): void {
    if (event.type === "tool_execution_start") {
      const args = formatToolArguments(
        event.toolName,
        event.arguments,
        event.metadata !== undefined ? { metadata: event.metadata } : undefined,
      );
      const displayName = formatToolDisplayName(event.toolName, event.metadata);
      const line = `${displayName}${args.length > 0 ? ` ${args}` : ""}`;
      // Settle the text streamed so far first, so the call lands after the prose
      // that led to it rather than ahead of a still-buffered sentence.
      this.flushStreamBuffer();
      // The formatter styles its output for the Ink panel; the run is data that
      // other renderers lay out with their own colours.
      store.recordSubagentToolStart(regionId, {
        toolCallId: event.toolCallId,
        name: stripAnsiCodes(displayName),
        args: stripAnsiCodes(args),
      });
      // Leading newline so the line starts its own row rather than merging
      // onto a partial reasoning line already in the region.
      this.bufferStreamDelta({
        target: "ephemeral",
        regionId,
        delta: `\n${line}`,
        channel: "tail",
      });
      return;
    }
    if (event.type === "tool_execution_complete") {
      const failed = event.success === false;
      const summary = failed
        ? `${completedToolName ? `${completedToolName}: ` : ""}${event.error?.trim() || "Tool execution failed"}`
        : event.summary?.trim() ||
          (completedToolName ? formatToolResult(completedToolName, event.result) : "") ||
          completedToolName ||
          "Tool";
      const firstLine = summary.split("\n")[0] ?? summary;
      const glyph = failed ? getGlyphs().error : getGlyphs().success;
      const line = `${glyph} ${firstLine} (${event.durationMs}ms)`;
      this.flushStreamBuffer();
      store.recordSubagentToolEnd(regionId, event.toolCallId, {
        failed,
        summary: stripAnsiCodes(firstLine),
        durationMs: event.durationMs,
      });
      this.bufferStreamDelta({
        target: "ephemeral",
        regionId,
        delta: `\n${line}`,
        channel: "tail",
      });
    }
  }

  /**
   * Schedule a flush. The handler checks the open-structure heuristic before
   * flushing: if we're mid-table or mid-code-fence (and within the adaptive
   * wait cap), reschedule for another `textBufferMs` window so partial
   * structured content doesn't render incrementally.
   */
  private scheduleBufferFlush(delayMs: number): void {
    this.streamFlushTimeoutId = setTimeout(() => {
      if (!this.documentLease()) {
        this.discardStaleWork();
        return;
      }
      this.streamFlushTimeoutId = null;

      if (this.shouldDeferForOpenStructure()) {
        this.scheduleBufferFlush(this.textBufferMs);
        return;
      }

      this.adaptiveDeferStartedAt = null;
      this.flushStreamBuffer();
    }, delayMs);
  }

  /**
   * True when the next flush should be deferred because the cumulative
   * response text ends inside an open markdown structure. Capped by
   * MAX_ADAPTIVE_WAIT_MS so a runaway open structure (e.g. a 200-line code
   * block) doesn't keep the live area silent indefinitely.
   */
  private shouldDeferForOpenStructure(): boolean {
    if (!isInsideOpenStructure(this.cumulativeResponseText)) {
      return false;
    }
    if (this.adaptiveDeferStartedAt === null) {
      this.adaptiveDeferStartedAt = Date.now();
      return true;
    }
    return Date.now() - this.adaptiveDeferStartedAt < InkStreamingRenderer.MAX_ADAPTIVE_WAIT_MS;
  }

  /**
   * Flush any buffered streaming deltas immediately. Called whenever we
   * need on-screen content to be in sync (kind transitions, completion,
   * abort, reset, etc.) so we never lose a tail.
   *
   * Coalesces consecutive entries that target the same destination
   * (same scrollback kind, or same ephemeral region id) into a single
   * append call, so the underlying store sees one update per run instead
   * of one per token.
   */
  private flushStreamBuffer(): void {
    if (!this.documentLease()) {
      this.discardStaleWork();
      return;
    }
    if (this.streamFlushTimeoutId !== null) {
      clearTimeout(this.streamFlushTimeoutId);
      this.streamFlushTimeoutId = null;
    }
    // Manual flush short-circuits adaptive deferral — drop the wait timer.
    this.adaptiveDeferStartedAt = null;
    if (this.streamBuffer.length === 0) {
      return;
    }
    const buffered = this.streamBuffer;
    this.streamBuffer = [];

    let run: BufferedStreamDelta | null = null;
    for (const entry of buffered) {
      if (run === null) {
        run = entry;
        continue;
      }
      if (sameBufferTarget(run, entry)) {
        run = { ...run, delta: run.delta + entry.delta };
      } else {
        this.dispatchBufferedDelta(run);
        run = entry;
      }
    }
    if (run !== null && run.delta.length > 0) {
      this.dispatchBufferedDelta(run);
    }
  }

  reset(options?: { readonly preserveTurn?: boolean }): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (!this.documentLease()) {
        this.discardStaleWork();
        return;
      }
      this.acc.activeTools.clear();
      this.acc.isThinking = false;
      this.acc.lastAgentHeaderWritten = false;
      if (options?.preserveTurn !== true) {
        this.turn = EMPTY_TURN;
        this.pendingRetries = createRetryWasteTally();
      }
      this.acc.lastAppliedTextSequence = -1;
      this.seenLength = 0;
      this.hasStreamedText = false;
      this.cumulativeResponseText = "";
      this.lastUpdateTime = 0;
      this.pendingActivity = null;
      if (this.updateTimeoutId) {
        clearTimeout(this.updateTimeoutId);
        this.updateTimeoutId = null;
      }
      // Flush buffered deltas BEFORE collapsing the reasoning region so any
      // in-flight reasoning text lands in the panel before it collapses.
      this.flushStreamBuffer();
      this.collapseReasoningRegion();
      if (this.streamTarget.kind === "scrollback") {
        store.finalizeStream();
        store.setActivity({ phase: "idle" });
      }
    });
  }

  flush(): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (!this.documentLease()) {
        this.discardStaleWork();
        return;
      }
      if (this.updateTimeoutId) {
        clearTimeout(this.updateTimeoutId);
        this.updateTimeoutId = null;
      }
      this.pendingActivity = null;
      this.acc.activeTools.clear();
      // Flush buffered deltas BEFORE collapsing the reasoning region so any
      // in-flight reasoning text lands in the panel before it collapses.
      this.flushStreamBuffer();
      this.collapseReasoningRegion();
      if (this.streamTarget.kind === "scrollback") {
        store.finalizeStream();
        store.setActivity({ phase: "idle" });
      }
    });
  }

  /**
   * The Esc/Ctrl+C handler belongs to the run, which installs it when it starts and removes
   * it when it ends; reset() and flush() run many times inside one run (every retried model
   * call resets the renderer) and leave it alone, or a run that had retried once could no
   * longer be stopped. A sub-agent's renderer does not install one either: the store holds
   * a single handler, the parent run's interrupt already cancels its children, and a child
   * clearing the handler as it finished would leave the parent unstoppable.
   */
  setInterruptHandler(handler: (() => void) | null): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (this.streamTarget.kind === "ephemeral") {
        return;
      }
      store.setInterruptHandler(handler);
    });
  }

  setBackgroundHandler(handler: (() => void) | null): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (this.streamTarget.kind === "ephemeral") {
        return;
      }
      store.setBackgroundHandler(handler);
    });
  }

  /**
   * Events that should finalize the pending streaming buffer before the rest
   * of `handleEvent` runs. Centralizes the settle-before-emit rule so any
   * non-streaming event that may emit visible output cannot interleave with
   * an open pending tail.
   *
   * Excluded from this list:
   * - `text_chunk` / `thinking_chunk`: stream events; they extend pending in place.
   * - `stream_start` / `thinking_start`: round/phase boundaries; pending is
   *   expected to be null at these points (prior round's `complete`/`error`/
   *   `flush` finalized it).
   * - `complete`: settled inside `handleComplete`, where the surrounding
   *   metrics/cost/idle work needs to come AFTER the finalize.
   * - `usage_update`: no visible output; settling here would prematurely commit
   *   the pending tail to scrollback when usage events fire mid-stream.
   * - `thinking_complete`: a model that thinks again part-way through its answer
   *   is still writing one message, so the answer keeps streaming into one block.
   */
  private static readonly SETTLE_BEFORE: ReadonlySet<StreamEvent["type"]> = new Set([
    "text_start",
    "tools_detected",
    "tool_execution_start",
    "tool_execution_complete",
    "error",
  ]);

  /**
   * Events that should close any open reasoning panel. Once the model
   * transitions out of reasoning (into response or tools), the panel
   * collapses to a one-line summary. The full reasoning text is captured
   * into the store's expandable-reasoning slot so Ctrl-R can re-emit it.
   */
  private static readonly COLLAPSE_REASONING_BEFORE: ReadonlySet<StreamEvent["type"]> = new Set([
    "thinking_complete",
    "text_start",
    "tools_detected",
    "tool_execution_start",
    "error",
  ]);

  /** Collapse the active reasoning panel (if any) with a duration+token summary. */
  private collapseReasoningRegion(tokens?: number): void {
    if (this.reasoningRegionId === null) {
      return;
    }

    const durationMs = Date.now() - this.reasoningStartedAt;
    const seconds = (durationMs / 1000).toFixed(1);
    const tokenSegment = tokens !== undefined ? ` · ${tokens} tokens` : "";
    // A provider that reasons without returning the text leaves Ctrl+R nothing to expand.
    const expandHint = this.reasoningFullText.trim().length > 0 ? " · ctrl+r to expand" : "";
    const line = chalk.dim(
      chalk.italic(`${getGlyphs().success} Reasoning · ${seconds}s${tokenSegment}${expandHint}`),
    );

    store.collapseEphemeral(this.reasoningRegionId, {
      line,
      fullText: this.reasoningFullText,
      durationMs,
      ...(tokens !== undefined && { tokens }),
    });

    this.reasoningRegionId = null;
    this.reasoningFullText = "";
    this.reasoningStartedAt = 0;
  }

  handleEvent(event: StreamEvent): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (!this.documentLease()) {
        this.discardStaleWork();
        return;
      }
      if (InkStreamingRenderer.SETTLE_BEFORE.has(event.type)) {
        // Flush any in-flight buffered deltas BEFORE finalizing the stream
        // so they land in the slice that's about to settle, not the next one.
        this.flushStreamBuffer();
        if (this.streamTarget.kind === "scrollback") {
          store.finalizeStream();
        }
      }

      // Close any open reasoning panel before non-reasoning events. Tokens
      // aren't available until usage_update / complete; collapse with a
      // duration-only summary now and let later events refine if needed.
      if (
        this.streamTarget.kind === "scrollback" &&
        InkStreamingRenderer.COLLAPSE_REASONING_BEFORE.has(event.type)
      ) {
        this.collapseReasoningRegion();
      }

      // Anything the model sends after a retry means the retry went through. A new
      // attempt opening (stream_start) does not: it may fail and be retried again.
      if (this.streamTarget.kind === "scrollback" && event.type !== "stream_start") {
        const recovered = store.getRetryNoticeSnapshot();
        if (recovered !== null) {
          store.setRetryNotice(null);
          store.printOutput({
            type: "info",
            message: { kind: "notice", tone: "info", text: retryRecoveredLine(recovered) },
            timestamp: new Date(),
          });
        }
      }

      if (event.type === "stream_start") {
        this.seenLength = 0;
        this.hasStreamedText = false;
        if (this.streamTarget.kind === "scrollback") {
          store.updateRunStats({
            provider: event.provider,
            model: event.model,
            ...(event.contextWindow !== undefined && { maxContextTokens: event.contextWindow }),
          });
        }
      }

      if (this.displayConfig.showReasoning) {
        if (event.type === "thinking_start") {
          if (this.streamTarget.kind === "ephemeral") {
            // Subagent reasoning lives in the subagent's own panel — no
            // separate reasoning region.
          } else if (this.reasoningRegionId === null) {
            this.reasoningRegionId = store.openEphemeral(
              "reasoning",
              "Reasoning",
              InkStreamingRenderer.reasoningPanelLines(),
            );
            this.reasoningFullText = "";
            this.reasoningStartedAt = Date.now();
          }
        }
        if (event.type === "thinking_chunk") {
          if (this.streamTarget.kind === "ephemeral") {
            // Sub-agent reasoning streams into the sub-agent's own panel.
            this.bufferStreamDelta({
              target: "ephemeral",
              regionId: this.streamTarget.regionId,
              delta: event.content,
              channel: "reasoning",
            });
          } else {
            // Main-agent reasoning streams into its own dedicated panel.
            // Open lazily if a chunk somehow arrives without thinking_start.
            if (this.reasoningRegionId === null) {
              this.reasoningRegionId = store.openEphemeral(
                "reasoning",
                "Reasoning",
                InkStreamingRenderer.reasoningPanelLines(),
              );
              this.reasoningStartedAt = Date.now();
              this.reasoningFullText = "";
            }
            this.reasoningFullText += event.content;
            this.bufferStreamDelta({
              target: "ephemeral",
              regionId: this.reasoningRegionId,
              delta: event.content,
            });
          }
        }
      }

      if (event.type === "prompt_cache") {
        this.pendingCacheReason = event.reason;
        return;
      }

      if (event.type === "complete") {
        this.handleComplete(event);
        return;
      }

      if (event.type === "llm_attempt_failed") {
        addFailedAttemptReceipt(
          this.pendingRetries,
          event.usage,
          event.usageUnknown,
          event.retried,
        );
        if (!event.retried) {
          this.flushFailedAttemptReceipt();
        }
        return;
      }

      // Read before reduceEvent clears the entry on completion; the panel
      // line needs the tool name to format its result summary.
      const completedToolName =
        event.type === "tool_execution_complete"
          ? this.acc.activeTools.get(event.toolCallId)?.toolName
          : undefined;
      if (event.type === "tool_execution_complete" && this.streamTarget.kind === "scrollback") {
        this.storeExpandableDiff(completedToolName, event.result);
      }
      if (event.type === "error") {
        this.acc.activeTools.clear();
        // The turn ends here, so what it thought settles above the error.
        if (this.streamTarget.kind === "scrollback") {
          store.settleTurnThought();
        }
      }

      const result = reduceEvent(this.acc, event);

      // Each renderer publishes into its own feed. The parent stream remains
      // active while a child starts, changes phase, completes, or retries.
      const isSubagentToolEvent =
        this.streamTarget.kind === "ephemeral" &&
        (event.type === "tools_detected" ||
          event.type === "tool_execution_start" ||
          event.type === "tool_execution_complete");

      if (this.streamTarget.kind === "ephemeral") {
        if (isSubagentToolEvent) {
          this.appendToolActivityToEphemeral(event, this.streamTarget.regionId, completedToolName);
        } else {
          for (const entry of result.outputs) {
            const content = contentFromOutput(entry);
            const text =
              content.kind === "header"
                ? `${content.name} · ${content.provider ?? ""}/${content.model ?? ""}`
                : content.kind === "notice"
                  ? content.text
                  : undefined;
            if (text !== undefined) {
              this.bufferStreamDelta({
                target: "ephemeral",
                regionId: this.streamTarget.regionId,
                delta: `\n${text}`,
                channel: "note",
              });
            }
          }
        }
      } else {
        for (const entry of result.outputs) {
          store.printOutput(entry);
        }
      }

      if (event.type === "text_start") {
        // What the turn thought so far settles as one line just above the
        // answer it led to. Printed here rather than updated later, because
        // Ink's static scrollback never repaints a line it has written.
        if (this.streamTarget.kind === "scrollback") {
          store.settleTurnThought();
        }
        // Reasoning was finalized by thinking_complete (or there was none).
        // Reset stream-text bookkeeping for the new response stream.
        this.seenLength = 0;
        this.hasStreamedText = false;
        // The cumulative response text only matters within a single
        // response stream — drop it so the open-structure heuristic sees
        // a clean buffer for the new turn.
        this.cumulativeResponseText = "";
      }

      if (event.type === "text_chunk") {
        const delta = this.consumeTextDelta(event);
        if (delta.length > 0) {
          if (this.streamTarget.kind === "ephemeral") {
            // Sub-agent response streams into the sub-agent's own panel.
            this.bufferStreamDelta({
              target: "ephemeral",
              regionId: this.streamTarget.regionId,
              delta,
            });
          } else {
            // Main-agent response streams into the global scrollback.
            this.bufferStreamDelta({ target: "stream", kind: "response", delta });
          }
          this.hasStreamedText = true;
        }
      }

      if (result.activity && this.streamTarget.kind === "scrollback") {
        const phase = result.activity.phase;
        if (phase === "thinking" || phase === "streaming") {
          this.throttledSetActivity(result.activity);
          // A model turn or streaming answer is the run working. Deduped by the
          // emitter, so the steady state costs nothing.
          reportProgramStatus({ state: "working" });
        } else {
          this.lastUpdateTime = Date.now();
          this.pendingActivity = null;
          store.setActivity(result.activity);
          // A tool is running: the run is working on it, and the tool name is the
          // one piece of state a tab badge can actually use.
          const activeTool =
            result.activity.phase === "tool-execution" ? result.activity.tools[0] : undefined;
          if (activeTool !== undefined) {
            reportProgramStatus({ state: "working", msg: activeTool.toolName });
          }
        }
      }
    }).pipe(
      Effect.catchDefect((defect) =>
        Effect.sync(() => {
          const message = toError(defect).message;
          const text = `Stream rendering error (${event.type}): ${message}`;
          if (this.streamTarget.kind === "ephemeral") {
            store.appendEphemeral(this.streamTarget.regionId, text, "note");
          } else {
            store.printOutput({ type: "warn", message: text, timestamp: new Date() });
          }
        }),
      ),
    );
  }

  private handleComplete(event: Extract<StreamEvent, { type: "complete" }>): void {
    if (this.updateTimeoutId) {
      clearTimeout(this.updateTimeoutId);
      this.updateTimeoutId = null;
      this.pendingActivity = null;
    }

    // Drain buffered deltas + close any open reasoning panel before the
    // turn settles, so neither leaves a hanging tail in scrollback.
    this.flushStreamBuffer();
    this.collapseReasoningRegion();
    if (this.streamTarget.kind === "scrollback") {
      store.finalizeStream();
    }
    // A complete event is the terminal boundary for the renderer, even when
    // an execution path did not deliver a matching tool completion event.
    // Clear the accumulator so a tool from this turn cannot reappear when the
    // renderer is reused for the next turn.
    this.acc.activeTools.clear();

    if (!this.hasStreamedText) {
      this.printFinalResponse(event);
    }

    this.printOutro(event);

    if (this.streamTarget.kind === "scrollback") {
      store.setActivity({ phase: "idle" });
    }
    // Defensive reset so a reused renderer instance starts clean even if no
    // text_start fires before the next text_chunk.
    this.seenLength = 0;
    this.hasStreamedText = false;
    this.cumulativeResponseText = "";
  }

  /** Compute the new portion of the accumulated stream text, based on seenLength. */
  private consumeTextDelta(event: Extract<StreamEvent, { type: "text_chunk" }>): string {
    if (event.sequence !== this.acc.lastAppliedTextSequence) {
      return "";
    }
    const next = event.accumulated;
    if (next.length <= this.seenLength) {
      return "";
    }
    const delta = next.slice(this.seenLength);
    this.seenLength = next.length;
    return delta;
  }

  private printFinalResponse(event: Extract<StreamEvent, { type: "complete" }>): void {
    const markdown = event.response.content?.trim() ?? "";
    if (markdown.length === 0) {
      return;
    }
    if (this.streamTarget.kind === "ephemeral") {
      this.bufferStreamDelta({
        target: "ephemeral",
        regionId: this.streamTarget.regionId,
        delta: markdown,
        channel: "response",
      });
      return;
    }
    store.printOutput({
      type: "streamContent",
      message: { kind: "agent", markdown },
      timestamp: new Date(),
    });
  }

  /**
   * The turn outro: ONE quiet row closing the whole turn —
   * `12.3s · 4 steps · 65k in → 416 out · $0.08`.
   *
   * A turn that calls tools is several model requests, each ending in its own
   * `complete` event. Every request still updates the footer and the session
   * totals as it lands, but the row is printed only once the model answers
   * without asking for more tools; until then the step is added to the turn.
   * The per-step breakdown goes behind Ctrl+O when no truncated tool output
   * is already waiting there.
   */
  private printOutro(event: Extract<StreamEvent, { type: "complete" }>): void {
    const usage = event.response.usage;
    if (usage) {
      // The reply joins the history the next request sends, so the context it fills is
      // prompt plus completion: a 15K-token file write would otherwise leave the meter
      // that far below the count compaction triggers on.
      this.acc.lastPromptTokens = usage.promptTokens;
      if (this.streamTarget.kind === "scrollback") {
        store.updateRunStats({ tokensInContext: usage.promptTokens + usage.completionTokens });
      }
      store.addSessionUsage({
        promptTokens: usage.promptTokens,
        completionTokens: usage.completionTokens,
      });
    }

    const tokensPerSecond = event.metrics?.tokensPerSecond;
    const generationDurationMs =
      event.metrics === undefined
        ? undefined
        : event.totalDurationMs - event.metrics.firstTokenLatencyMs;
    const costUSD = this.recordStepCost(usage);
    const retryStats = this.takeRetryStats();
    const cacheReason = this.pendingCacheReason;
    this.pendingCacheReason = undefined;
    if (!this.showMetrics) {
      this.turn = EMPTY_TURN;
      return;
    }
    this.turn = addStep(this.turn, {
      durationMs: event.totalDurationMs,
      ...retryStats,
      ...(usage
        ? {
            promptTokens: usage.promptTokens,
            completionTokens: usage.completionTokens,
            ...cacheStepFields(usage, cacheReason),
          }
        : event.metrics?.totalTokens !== undefined
          ? { totalTokens: event.metrics.totalTokens }
          : {}),
      ...(costUSD !== undefined ? { costUSD } : {}),
      ...(generationDurationMs !== undefined &&
      Number.isFinite(generationDurationMs) &&
      generationDurationMs > 0
        ? { generationDurationMs }
        : {}),
      ...(tokensPerSecond !== undefined && Number.isFinite(tokensPerSecond)
        ? { tokensPerSecond }
        : {}),
    });

    if ((event.response.toolCalls?.length ?? 0) > 0) {
      return;
    }

    if (this.streamTarget.kind === "scrollback") {
      store.settleTurnThought();
    }
    const finishedAt = Date.now();
    const turn: TurnTotals = { ...this.turn, finishedAt };
    this.turn = EMPTY_TURN;
    if (event.metrics === undefined) {
      return;
    }
    const line = formatTurnReceipt(turn);
    if (line === undefined) {
      return;
    }

    if (this.streamTarget.kind === "ephemeral") {
      this.bufferStreamDelta({
        target: "ephemeral",
        regionId: this.streamTarget.regionId,
        delta: `\n${getGlyphs().success} ${line}`,
        channel: "note",
      });
      return;
    }

    store.printOutput({ type: "log", message: "", timestamp: new Date() });
    store.printOutput({
      type: "debug",
      message: { kind: "turn-receipt", steps: turn.steps, finishedAt },
      timestamp: new Date(),
    });
    if (turn.steps.length > 1 && store.getExpandableDiff() === null) {
      store.setExpandableDiff(formatStepBreakdown(turn));
    }
  }

  /** End a failed step's receipt now, so its retry spend cannot leak into the next turn. */
  private flushFailedAttemptReceipt(): void {
    const retryStats = this.takeRetryStats();
    if (!this.showMetrics) {
      return;
    }
    const finishedAt = Date.now();
    const turn = addStep(EMPTY_TURN, { durationMs: 0, ...retryStats });
    const line = formatTurnReceipt({ ...turn, finishedAt });
    if (line === undefined) {
      return;
    }
    if (this.streamTarget.kind === "ephemeral") {
      this.bufferStreamDelta({
        target: "ephemeral",
        regionId: this.streamTarget.regionId,
        delta: `\n${line}`,
        channel: "note",
      });
    } else {
      store.printOutput({
        type: "debug",
        message: { kind: "turn-receipt", steps: turn.steps, finishedAt },
        timestamp: new Date(),
      });
    }
  }

  /**
   * The retried attempts since the last step, priced from the usage the provider reported for
   * them, and the tally cleared. A cold pricing cache leaves the figure unpriced, which the
   * receipt shows as unknown rather than zero.
   */
  private takeRetryStats(): Pick<StepStats, "retries" | "wastedUSD" | "wasteLowerBound"> {
    const tally = this.pendingRetries;
    if (tally.failedAttempts === 0) {
      return {};
    }
    this.pendingRetries = createRetryWasteTally();
    const provider = this.acc.currentProvider;
    const model = this.acc.currentModel;
    const pricing = provider && model ? getModelsDevMetadataSync(model, provider) : undefined;
    const waste = computeRetryWaste(
      tally,
      pricing,
      Boolean(provider && model && isZeroCostLocalModel(provider, model)),
    );
    if (waste.wastedUSD !== undefined && waste.wastedUSD > 0) {
      this.rollCostIntoFooter(waste.wastedUSD);
    }
    return {
      retries: waste.retries,
      ...(waste.wastedUSD !== undefined ? { wastedUSD: waste.wastedUSD } : {}),
      ...(waste.lowerBound ? { wasteLowerBound: true } : {}),
    };
  }

  /** Add known spend from an accepted request or failed attempt to the shared session footer. */
  private rollCostIntoFooter(totalCost: number): void {
    if (!this.documentLease()) {
      return;
    }
    this.acc.cumulativeCostUSD += totalCost;
    store.addSessionCostUSD(totalCost);
    const { currentModel: model, currentProvider: provider } = this.acc;
    if (this.streamTarget.kind === "scrollback" && model && provider) {
      store.updateRunStats({ model, provider });
    }
  }

  /**
   * Price one model request and roll it into the footer and session totals.
   * Returns the cost when pricing was available synchronously, so the turn
   * receipt can include it; a cold pricing cache still reaches the footer.
   */
  private recordStepCost(
    usage: Extract<StreamEvent, { type: "complete" }>["response"]["usage"],
  ): number | undefined {
    const provider = this.acc.currentProvider;
    const model = this.acc.currentModel;
    if (!usage || !provider || !model) {
      return undefined;
    }
    const computeCost = (meta: UsageCostPricing | undefined): number | null =>
      computeUsageCostUSD(usage, meta);

    if (usage.billedCostUSD !== undefined) {
      this.rollCostIntoFooter(usage.billedCostUSD);
      return usage.billedCostUSD;
    }

    const cachedMeta = getModelsDevMetadataSync(model, provider);
    if (cachedMeta !== undefined) {
      const totalCost = computeCost(cachedMeta);
      if (totalCost === null) {
        return undefined;
      }
      this.rollCostIntoFooter(totalCost);
      return totalCost;
    }
    void getModelsDevMetadata(model, provider)
      .then((meta) => {
        const totalCost = computeCost(meta);
        if (totalCost !== null) {
          this.rollCostIntoFooter(totalCost);
        }
      })
      .catch(() => {
        /* pricing unavailable */
      });
    return undefined;
  }

  private storeExpandableDiff(toolName: string | undefined, result: string): void {
    if (toolName !== undefined && isDiffReceiptTool(toolName)) {
      const mutationPayload = fileMutationDiffText(result);
      if (mutationPayload !== null) {
        store.setExpandableDiff(mutationPayload);
      }
      return;
    }

    // A shell command expands to its output as text, the same text the fullscreen receipt opens
    // in place, not the JSON result it was parsed from.
    if (toolName === "execute_command" || toolName === "execute_execute_command") {
      const output = commandResultText(result);
      const preview = commandOutputPreview(result);
      if (output !== undefined && output.trim() !== preview?.trim()) {
        store.setExpandableDiff(output);
      }
      return;
    }

    // Generic tools: when the on-screen summary truncates the result, keep
    // the full text expandable via the same Ctrl+O affordance as diffs.
    const payload = expandableToolResultPayload(result);
    if (payload !== null) {
      store.setExpandableDiff(payload);
    }
  }

  /**
   * Throttled activity state update. Limits React re-renders to once per
   * UPDATE_THROTTLE_MS while always flushing the latest pending state.
   *
   * Streaming response text is stored RAW by the reducer and only formatted
   * (markdown + wrapping + padding) here, right before pushing to the store.
   * This avoids expensive formatting on every token (~80/sec) — it only
   * happens at the throttle rate (~10/sec).
   */
  private throttledSetActivity(activity: ActivityState): void {
    const now = Date.now();
    const timeSinceLastUpdate = now - this.lastUpdateTime;

    if (timeSinceLastUpdate < this.updateThrottleMs) {
      // Always store the latest activity so the timer flushes the newest state
      this.pendingActivity = activity;
      if (!this.updateTimeoutId) {
        const delay = this.updateThrottleMs - timeSinceLastUpdate;
        this.updateTimeoutId = setTimeout(() => {
          if (!this.documentLease()) {
            this.discardStaleWork();
            return;
          }
          this.updateTimeoutId = null;
          this.lastUpdateTime = Date.now();
          if (this.pendingActivity) {
            const nextActivity = this.pendingActivity;
            this.pendingActivity = null;
            store.flushOutputBatchNow();
            store.setActivity(nextActivity);
          }
        }, delay);
      }
      return;
    }

    this.lastUpdateTime = now;
    this.pendingActivity = null;
    store.flushOutputBatchNow();
    store.setActivity(activity);
  }

  /** Apply markdown formatting based on display mode (no wrapping). */
}

/**
 * Queued approval request with its resolve callback.
 */
interface QueuedApproval {
  request: ApprovalRequest;
  resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void;
}

/**
 * Queued user input request with its resolve callback.
 */
interface QueuedUserInput {
  request: UserInputRequest;
  resume: (effect: Effect.Effect<UserInputOutcome, never>) => void;
}

/**
 * Ink implementation of PresentationService.
 *
 * Critical: does NOT write to stdout directly (which would clobber Ink rendering).
 * Instead, it pushes output into the Ink store.
 */
/** The stop summary from what the store holds for the current turn. */
function inkStopSummary(): InterruptSummary | null {
  // Receipts printed this tick are still batched; read the turn as it really stands.
  store.flushOutputBatchNow();
  const session = store.getSessionSnapshot();
  const entries = store.getDocumentSnapshot().entries;
  let start = entries.length;
  while (start > 0 && entries[start - 1]?.content.kind !== "user") {
    start -= 1;
  }
  const turnEntries = entries.slice(start);
  // The fullscreen bridge settles the stop the moment the keys are pressed; a second
  // summary when the run unwinds would print the same block twice.
  if (turnEntries.some((entry) => entry.content.kind === "stopped")) {
    return null;
  }
  const receipts = turnEntries.flatMap((entry): ReceiptFacts[] => {
    return entry.content.kind === "tool" ? [entry.content.receipt] : [];
  });
  const activity = session.activity;
  const running =
    activity.phase === "tool-execution"
      ? activity.tools.map((tool) => ({ app: tool.toolName, operation: tool.argsPreview ?? "" }))
      : [];
  const todos = activity.phase === "tool-execution" ? (activity.todoSnapshot ?? []) : [];
  const approval = session.approvalRequest;
  return interruptSummary({
    elapsedMs: session.busySince === null ? 0 : Date.now() - session.busySince,
    receipts,
    runningTools: running,
    ...(approval === null ? {} : { pendingApproval: approvalFacts(approval).title }),
    todos,
  });
}

/** Labels share a column so the approval's values line up and read as a record. */

export class InkPresentationService implements PresentationService {
  // Approval queue to handle parallel tool calls
  private approvalQueue: QueuedApproval[] = [];
  /** Questions answered in the current set, for the `1 of 2` position. */
  private questionsAnswered = 0;
  /** Questions still queued behind the one on screen when it opened. */
  private questionsWaiting = 0;
  private isProcessingApproval: boolean = false;

  // User input queue to handle parallel requestUserInput calls
  private userInputQueue: QueuedUserInput[] = [];
  private isProcessingUserInput: boolean = false;

  // Signal for tool execution start synchronization
  private pendingExecutionSignal: (() => void) | null = null;
  /** The request whose card or follow-up prompt is showing, until it is answered. */
  private activeApprovalResume: ((effect: Effect.Effect<ApprovalOutcome, never>) => void) | null =
    null;

  constructor(
    private readonly displayConfig: DisplayConfig,
    private readonly notificationService: NotificationService | null,
  ) {
    store.setCollapseReasoning(displayConfig.collapseReasoning !== false);
  }

  /** Format markdown using the display mode from config. No pre-wrapping. */
  private formatMarkdownText(text: string): string {
    return formatMarkdownForDisplay(text, this.displayConfig.mode);
  }

  presentThinking(agentName: string, _isFirstIteration: boolean): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.setActivity({
        phase: "thinking",
        agentName,
      });
    });
  }

  presentCompletion(_agentName: string): Effect.Effect<void, never> {
    // Intentionally silent: the turn outro line (duration · tokens · cost)
    // already marks completion — a second "completed successfully" banner
    // was pure noise.
    // The terminal inbox does keep a "finished, unviewed" record for turns that
    // ran while the person was in another tab; the outro is what they read, the
    // badge is what gets them back.
    reportProgramStatus({ state: "done" });
    return Effect.void;
  }

  presentInterrupted(_agentName: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      // The fullscreen transcript settles the stop as its own block, snapshotted when the
      // key was pressed. The Ink transcript prints the same summary here, from the turn's
      // receipts and whatever was still pending, in the same words.
      const summary = inkStopSummary();
      if (summary === null) {
        return;
      }
      store.printOutput({
        type: "info",
        message: { kind: "stopped", summary },
        timestamp: new Date(),
      });
    });
  }

  presentWarning(agentName: string, message: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.printOutput({
        type: "warn",
        message: { kind: "notice", tone: "warn", text: `${agentName}: ${message}` },
        timestamp: new Date(),
      });
    });
  }

  presentAgentResponse(
    agentName: string,
    content: string,
    options?: { readonly ephemeralRegionId: string },
  ): Effect.Effect<void, never> {
    return Effect.sync(() => {
      if (options !== undefined) {
        store.appendEphemeral(options.ephemeralRegionId, content, "response");
        return;
      }
      store.printOutput({
        type: "log",
        message: { kind: "header", name: agentName },
        timestamp: new Date(),
      });
      store.printOutput({
        type: "streamContent",
        message: { kind: "agent", markdown: content },
        timestamp: new Date(),
      });
    });
  }

  renderMarkdown(markdown: string): Effect.Effect<string, never> {
    return Effect.sync(() => this.formatMarkdownText(markdown));
  }

  formatToolArguments(toolName: string, args?: Record<string, unknown>): string {
    return formatToolArguments(toolName, args);
  }

  formatToolResult(toolName: string, result: string): string {
    return formatToolResult(toolName, result);
  }

  formatToolExecutionStart(
    toolName: string,
    args?: Record<string, unknown>,
    options?: { metadata?: Record<string, unknown> },
  ): Effect.Effect<string, never> {
    const formatArgsOpts =
      options?.metadata !== undefined ? { metadata: options.metadata } : undefined;
    return formatToolExecutionStartEffect(
      formatToolDisplayName(toolName, options?.metadata),
      formatToolArguments(toolName, args, formatArgsOpts),
    );
  }

  formatToolExecutionComplete(
    summary: string | null,
    durationMs: number,
  ): Effect.Effect<string, never> {
    return formatToolExecutionCompleteEffect(summary, durationMs);
  }

  formatToolExecutionError(errorMessage: string, durationMs: number): Effect.Effect<string, never> {
    return formatToolExecutionErrorEffect(errorMessage, durationMs);
  }

  formatToolsDetected(
    agentName: string,
    toolNames: readonly string[],
    toolsRequiringApproval: readonly string[],
  ): Effect.Effect<string, never> {
    return formatToolsDetectedEffect(agentName, toolNames, toolsRequiringApproval);
  }

  createStreamingRenderer(
    config: StreamingRendererConfig,
  ): Effect.Effect<StreamingRenderer, never> {
    return Effect.sync(() => {
      return new InkStreamingRenderer(
        config.agentName,
        config.showMetrics,
        config.displayConfig,
        config.streamingConfig,
        undefined,
        config.streamTarget ?? { kind: "scrollback" },
      );
    });
  }

  capturesEphemeralRunDetails(): boolean {
    return true;
  }

  writeOutput(message: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.printOutput({ type: "log", message, timestamp: new Date() });
    });
  }

  writeError(message: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.printOutput({ type: "error", message, timestamp: new Date() });
    });
  }

  writeBlankLine(): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.printOutput({ type: "log", message: "", timestamp: new Date() });
    });
  }

  presentRetry(notice: LlmRetryNotice): Effect.Effect<void, never> {
    return Effect.sync(() => {
      const now = Date.now();
      const scheduled = { ...notice, retryAt: now + notice.retryInMs };
      store.setRetryNotice(scheduled);
      // The Ink transcript has no live band, so it prints the band's words once. The
      // fullscreen transcript skips this line and draws the band from the store instead.
      store.printOutput({
        type: "info",
        message: {
          kind: "notice",
          tone: "info",
          text: retryLine(scheduled, now),
          audience: "classic",
        },
        timestamp: new Date(),
      });
    });
  }

  presentStatus(
    message: string,
    level: "info" | "success" | "warning" | "error" | "progress",
  ): Effect.Effect<void, never> {
    return Effect.sync(() => {
      const tone =
        level === "error"
          ? "error"
          : level === "warning"
            ? "warn"
            : level === "success"
              ? "success"
              : "info";
      store.printOutput({
        type: tone,
        message: { kind: "notice", tone, text: message },
        timestamp: new Date(),
      });
    });
  }

  openEphemeralRegion(
    kind: EphemeralRegionKind,
    label: string,
    options?: EphemeralRegionOptions,
  ): Effect.Effect<string, never> {
    return Effect.sync(() =>
      store.openEphemeral(
        kind,
        label,
        kind === "subagent" ? SUBAGENT_PANEL_LINES : 8,
        options?.agentRun,
      ),
    );
  }

  /**
   * Core's appends are status lines for the live panel (a sub-agent's task preview,
   * compaction phases). A tracked run already holds the full task, so they stay in
   * the tail.
   */
  appendEphemeralRegion(regionId: string, text: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.appendEphemeral(regionId, text, "tail");
    });
  }

  replaceEphemeralRegion(regionId: string, text: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.replaceEphemeral(regionId, text);
    });
  }

  collapseEphemeralRegion(
    regionId: string,
    label: string,
    outcome: EphemeralRegionCollapse,
  ): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.collapseEphemeral(regionId, {
        line: formatSubagentCollapseLine(label, outcome),
        durationMs: outcome.durationMs,
        status: outcome.status,
      });
    });
  }

  recordEphemeralRegionParentMessage(
    regionId: string,
    message: string,
  ): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.recordSubagentParentMessage(regionId, message);
    });
  }

  takeEphemeralRegionMessage(regionId: string): Effect.Effect<string | undefined, never> {
    return Effect.sync(() => store.takeSubagentMessage(regionId));
  }

  requestApproval(request: ApprovalRequest): Effect.Effect<ApprovalOutcome, never> {
    return Effect.callback((resume) => {
      // Add to queue and process
      this.approvalQueue.push({ request, resume });
      this.processNextApproval();
      // A caller stopped while it waits (a sub-agent cancelled mid-approval) takes its request
      // back, so its card never lingers and the approvals queued behind it still get asked.
      return Effect.sync(() => this.withdrawApproval(resume));
    });
  }

  private withdrawApproval(resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void): void {
    const queued = this.approvalQueue.findIndex((entry) => entry.resume === resume);
    if (queued !== -1) {
      const [withdrawn] = this.approvalQueue.splice(queued, 1);
      logInfo("Approval withdrawn before it was shown", {
        toolName: withdrawn?.request.toolName ?? null,
        stillQueued: this.approvalQueue.length,
      });
      return;
    }
    if (this.activeApprovalResume !== resume) {
      return;
    }
    logInfo("Approval withdrawn while waiting for an answer", {
      stillQueued: this.approvalQueue.length,
    });
    this.activeApprovalResume = null;
    store.setPrompt(null);
    store.setApprovalRequest(null);
    this.isProcessingApproval = false;
    this.processNextApproval();
  }

  /**
   * Resumes the approval effect with the given outcome.
   * Waits for tool execution to start before processing the next approval.
   */
  private completeApproval(
    resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void,
    outcome: ApprovalOutcome,
  ): void {
    this.activeApprovalResume = null;
    resume(Effect.succeed(outcome));

    // If approved, wait for the tool execution to start before processing next approval
    // If rejected, we can proceed immediately since no tool will execute
    if (outcome.approved) {
      // Set up a signal that will be triggered by signalToolExecutionStarted
      this.pendingExecutionSignal = () => {
        this.pendingExecutionSignal = null;
        this.isProcessingApproval = false;
        this.processNextApproval();
      };
    } else {
      // No tool execution for rejected approvals, proceed immediately
      this.isProcessingApproval = false;
      this.processNextApproval();
    }
  }

  /**
   * Process the next approval request in the queue.
   * Only one approval prompt is shown at a time to avoid overwriting.
   */
  private processNextApproval(notify = true): void {
    // If already processing or queue is empty, do nothing
    if (this.isProcessingApproval || this.approvalQueue.length === 0) {
      return;
    }

    this.isProcessingApproval = true;
    const { request, resume } = this.approvalQueue.shift()!;
    this.activeApprovalResume = resume;

    // Re-check auto-approve status at dequeue time. A parallel tool's
    // "always approve" choice may have updated the shared allowlist while
    // this request was waiting in the queue.
    if (request.isAutoApproved?.()) {
      logDebug("Queued approval auto-approved by a choice made meanwhile", {
        toolName: request.toolName,
      });
      this.activeApprovalResume = null;
      resume(Effect.succeed({ approved: true as const }));
      this.isProcessingApproval = false;
      this.processNextApproval();
      return;
    }

    // The terminal's own inbox: a tab badge with the action waiting, so a run
    // parked on an approval in another tab is findable without hunting for it.
    // A sub-agent's approval is a step inside its parent's run; it reports under
    // its own id in a later revision.
    reportProgramStatus({ state: "blocked", kind: "permission", msg: request.message });
    logInfo("Approval shown", {
      toolName: request.toolName,
      riskLevel: request.riskLevel ?? null,
      picker: (request.options?.length ?? 0) > 0,
      stillQueued: this.approvalQueue.length,
      reshown: !notify,
    });
    // Send system notification for approval request.
    if (notify && this.notificationService) {
      Effect.runFork(
        this.notificationService
          .notify(`Agent needs approval for ${request.toolName}`, {
            title: "Jazz Approval Required",
            sound: true,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                logWarning("Approval notification failed", {
                  toolName: request.toolName,
                  errorType: errorTypeOf(error),
                }),
              ),
            ),
          ),
      );
    }

    // Format the approval message as an Ink bordered card

    const isPicker = (request.options?.length ?? 0) > 0;

    // The card's facts and words come from the shared approval model, the same function the
    // fullscreen card is built from: same account, same fields, same consequence, same verbs.
    const pendingApproval = {
      toolName: request.toolName,
      executeToolName: request.executeToolName,
      message: request.message,
      args: request.executeArgs,
      ...(request.previewDiff === undefined ? {} : { previewDiff: request.previewDiff }),
      ...(request.impact === undefined ? {} : { impact: request.impact }),
      ...(request.riskLevel === undefined ? {} : { riskLevel: request.riskLevel }),
      ...(request.warning === undefined ? {} : { warning: request.warning }),
      ...(request.editableArg === undefined ? {} : { editableArg: request.editableArg }),
    };
    const facts = approvalFacts(pendingApproval);
    const needsDetails =
      request.previewDiff !== undefined ||
      [
        approvalAccount(facts.account, facts.app),
        ...facts.fields.map((field) => field.value),
        ...(facts.intent.impact === undefined ? [] : [facts.intent.impact.value]),
      ].some(
        (value) => terminalCellWidth(value.replace(/\s+/g, " ")) > 120 || /[\r\n]/.test(value),
      );
    const details = [
      request.message,
      `Tool: ${request.toolName}`,
      JSON.stringify(request.executeArgs, null, 2),
      ...(request.impact === undefined ? [] : [`Impact: ${request.impact}`]),
      ...(request.warning === undefined ? [] : [`Warning: ${request.warning}`]),
      ...(request.previewDiff === undefined ? [] : [request.previewDiff]),
    ].join("\n\n");
    store.clearExpandableDiff();
    if (needsDetails) {
      store.setExpandableDiff(details);
    }

    const toolDisplayName = request.toolName;
    const rawCommand =
      request.toolName === "execute_command"
        ? typeof request.executeArgs["command"] === "string"
          ? request.executeArgs["command"]
          : null
        : null;

    // Extract a subcommand-level approval key (e.g. "git diff" instead of
    // "git diff --name-only") so one approval covers all flag variants.
    const approvalKey = rawCommand ? extractCommandApprovalKey(rawCommand) : null;

    // Picker-style request: the human chooses *which* capable model handles the work,
    // or declines. "Always approve" choices are deliberately absent — picking a row is
    // the whole decision, and there is nothing sensible to remember for next time.
    if (isPicker && request.options) {
      const pickerChoices: Array<{ label: string; value: string }> = request.options.map(
        (option) => ({
          label: option.detail ? `${option.label}  —  ${option.detail}` : option.label,
          value: option.id,
        }),
      );
      pickerChoices.push({ label: "No, don't delegate", value: "__decline__" });

      store.setPrompt({
        type: "select",
        message: "Pick a model",
        options: { choices: pickerChoices },
        resolve: (val: unknown) => {
          const choice = val as string;
          logInfo("Approval answered", {
            toolName: request.toolName,
            choice: choice === "__decline__" ? "decline" : "pick-model",
          });
          store.setPrompt(null);
          store.setApprovalRequest(null);
          store.printOutput({
            type: "log",
            message: `Pick a model: ${
              choice === "__decline__"
                ? CHALK_THEME.error("No")
                : CHALK_THEME.success(
                    request.options?.find((option) => option.id === choice)?.label ?? choice,
                  )
            }`,
            timestamp: new Date(),
          });

          if (choice === "__decline__") {
            this.promptRejectionMessage(resume);
            return;
          }
          this.completeApproval(resume, { approved: true, selectedOptionId: choice });
        },
      });
      return;
    }

    const choices: Array<{ label: string; value: string }> = [
      { label: `Yes, ${facts.intent.accept}`, value: "yes" },
    ];
    if (needsDetails) {
      choices.push({ label: "View the full request", value: "view_details" });
    }
    const editable = facts.editableArg;
    if (editable !== undefined && typeof request.executeArgs[editable] === "string") {
      choices.push({ label: `Edit the ${editable} first`, value: "edit" });
    }

    if (approvalKey) {
      const truncatedKey = approvalKey.length > 60 ? approvalKey.slice(0, 57) + "..." : approvalKey;
      choices.push({
        label: `Yes, and always approve "${truncatedKey}" for this session`,
        value: "always_command",
      });
    }

    const allowAlways = !isHttpApprovalTool(request.executeToolName);
    if (allowAlways) {
      choices.push({
        label: `Yes, and always approve ${toolDisplayName} for this session`,
        value: "always_tool",
      });
    }

    choices.push({ label: `No, ${facts.intent.reject}`, value: "no" });
    const offerYolo = allowAlways && store.canSwitchToYolo();
    if (offerYolo) {
      choices.push(APPROVE_AND_SWITCH_TO_YOLO);
    }

    // Publish the request itself alongside the menu. The fullscreen approval
    // card needs the account, the resulting fields and the consequence, none of
    // which survive being flattened into a list of choices.
    store.setApprovalRequest(pendingApproval);

    store.setPrompt({
      type: "select",
      message: "Approve this action?",
      options: { choices },
      resolve: (val: unknown) => {
        const choice = val as string;
        logInfo("Approval answered", { toolName: request.toolName, choice });
        if (choice === "view_details") {
          store.printOutput({ type: "log", message: details, timestamp: new Date() });
          this.reopenApproval(request, resume);
          return;
        }
        store.printOutput({
          type: "log",
          message: {
            kind: "notice",
            tone: "log",
            text: `Approve this action? ${choice === "no" ? "No" : "Yes"}`,
            audience: "classic",
          },
          timestamp: new Date(),
          // The fullscreen transcript states the outcome on the tool's own receipt.
        });

        const switchToYolo = choice === APPROVE_AND_SWITCH_TO_YOLO.value && offerYolo;
        if (choice === "yes" || switchToYolo) {
          if (switchToYolo) {
            store.requestModeSwitch("yolo");
          }
          store.setPrompt(null);
          store.setApprovalRequest(null);
          this.completeApproval(resume, { approved: true });
          return;
        }

        if (choice === "always_command" && approvalKey) {
          store.setPrompt(null);
          store.setApprovalRequest(null);
          this.completeApproval(resume, { approved: true, alwaysApproveCommand: approvalKey });
          return;
        }

        if (choice === "always_tool" && allowAlways) {
          store.setPrompt(null);
          store.setApprovalRequest(null);
          this.completeApproval(resume, { approved: true, alwaysApproveTool: toolDisplayName });
          return;
        }

        const editableArg = request.editableArg;
        const editableValue =
          editableArg === undefined ? undefined : request.executeArgs[editableArg];
        if (choice === "edit" && editableArg !== undefined && typeof editableValue === "string") {
          store.setPrompt(null);
          this.promptApprovalEdit(request, resume, editableArg, editableValue);
          return;
        }

        // Rejected: prompt for optional message to guide the agent
        store.setPrompt(null);
        store.setApprovalRequest(null);
        this.promptRejectionMessage(resume);
      },
    });
  }

  /** Return to the same decision without resolving the tool's approval promise. */
  private reopenApproval(
    request: ApprovalRequest,
    resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void,
  ): void {
    store.setPrompt(null);
    store.setApprovalRequest(null);
    this.approvalQueue.unshift({ request, resume });
    this.isProcessingApproval = false;
    this.processNextApproval(false);
  }

  /**
   * Let a person rewrite the request's editable argument, then run the rewrite. An empty
   * submission or esc goes back to the same approval, so editing never approves by accident.
   */
  private promptApprovalEdit(
    request: ApprovalRequest,
    resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void,
    editableArg: string,
    current: string,
  ): void {
    const backToApproval = (): void => this.reopenApproval(request, resume);
    store.setPrompt({
      type: "text",
      message: `Edit the ${editableArg}, then press enter to run it`,
      options: { defaultValue: current },
      resolve: (input: unknown) => {
        const edited = typeof input === "string" ? input.trim() : "";
        if (edited.length === 0) {
          backToApproval();
          return;
        }
        store.setPrompt(null);
        store.setApprovalRequest(null);
        this.completeApproval(resume, { approved: true, editedArgs: { [editableArg]: edited } });
      },
      reject: backToApproval,
    });
  }

  /**
   * Show follow-up text prompt after a rejection to let the user guide the agent.
   */
  private promptRejectionMessage(
    resume: (effect: Effect.Effect<ApprovalOutcome, never>) => void,
  ): void {
    const followUpMessage = "What should the agent do instead? (optional — press Enter to skip)";
    store.setPrompt({
      type: "text",
      message: followUpMessage,
      options: {},
      resolve: (input: unknown) => {
        store.setPrompt(null);
        store.setApprovalRequest(null);
        const userMessage = typeof input === "string" ? input.trim() : "";
        if (userMessage) {
          echoUserTurn(userMessage);
        }
        this.completeApproval(
          resume,
          userMessage
            ? ({ approved: false, userMessage } as const)
            : ({ approved: false } as const),
        );
      },
    });
  }

  reportConnector(name: string, status: "live" | "renew" | "offline"): Effect.Effect<void, never> {
    return Effect.sync(() => {
      store.setConnector(name, status);
    });
  }

  /** Both interactive interfaces render an approval the user answers in place. */
  canPromptForApproval(): boolean {
    return true;
  }

  /** The chat TUI renders to a terminal whose person can type `continue`. */
  canContinueRun(): boolean {
    return true;
  }

  signalToolExecutionStarted(): Effect.Effect<void, never> {
    return Effect.sync(() => {
      // If there's a pending signal callback, invoke it to allow the next
      // approval prompt to appear. The tool executor now fires this AFTER the
      // tool completes and its result card has printed (not at start), so
      // approvals and results never interleave: approve → run → result →
      // approve. The method name is kept for interface compatibility.
      if (this.pendingExecutionSignal) {
        this.pendingExecutionSignal();
      }
    });
  }

  requestUserInput(request: UserInputRequest): Effect.Effect<UserInputOutcome, never> {
    return Effect.callback((resume) => {
      // Add to queue and process
      this.userInputQueue.push({ request, resume });
      this.processNextUserInput();
    });
  }

  /**
   * Process the next user input request in the queue.
   */
  private processNextUserInput(): void {
    // If already processing or queue is empty, do nothing
    if (this.isProcessingUserInput || this.userInputQueue.length === 0) {
      return;
    }

    this.isProcessingUserInput = true;
    const { request, resume } = this.userInputQueue.shift()!;
    // Questions asked together are numbered as a set: `1 of 2`. The count restarts once
    // every queued question has been answered.
    this.questionsAnswered = this.questionsWaiting === 0 ? 0 : this.questionsAnswered;
    const position = {
      index: this.questionsAnswered + 1,
      total: this.questionsAnswered + 1 + this.userInputQueue.length,
    };
    this.questionsWaiting = this.userInputQueue.length;

    // The terminal's own inbox: the question is what a tab badge can show.
    reportProgramStatus({ state: "blocked", kind: "question", msg: request.question });

    // Send system notification for user input request.
    if (this.notificationService) {
      Effect.runFork(
        this.notificationService
          .notify(`Agent is asking a question`, {
            title: "Jazz Input Required",
            sound: true,
          })
          .pipe(
            Effect.catch((error) =>
              Effect.sync(() =>
                logWarning("Question notification failed", { errorType: errorTypeOf(error) }),
              ),
            ),
          ),
      );
    }

    // Show the question with formatted suggestions
    const separator = chalk.dim(separatorLine(50));
    store.printOutput({
      type: "log",
      message: `\n${separator}`,
      timestamp: new Date(),
    });
    store.printOutput({
      type: "log",
      message: `${CHALK_THEME.primary("❓")} ${chalk.bold(request.question)}`,
      timestamp: new Date(),
    });
    store.printOutput({
      type: "log",
      message: separator,
      timestamp: new Date(),
    });

    // Set up questionnaire prompt
    store.setPrompt({
      type: "questionnaire",
      message: request.question,
      options: {
        suggestions: request.suggestions,
        allowCustom: request.allowCustom,
        allowMultiple: request.allowMultiple,
        position,
      },
      resolve: (value: unknown) => {
        const response = String(value).trim();
        echoUserTurn(response);
        store.setPrompt(null);
        store.setApprovalRequest(null);
        this.questionsAnswered += 1;
        this.isProcessingUserInput = false;
        resume(
          Effect.succeed(
            response.length > 0 ? { kind: "answered", response } : { kind: "declined" },
          ),
        );
        this.processNextUserInput();
      },
      reject: () => {
        store.setPrompt(null);
        store.setApprovalRequest(null);
        this.questionsAnswered += 1;
        this.isProcessingUserInput = false;
        resume(Effect.succeed({ kind: "declined" })); // Dismissed the prompt.
        this.processNextUserInput();
      },
    });
  }

  /**
   * Ask for a secret in a concealed prompt: one bullet per character while typing, and only
   * the placeholder it is held under in the transcript afterwards. Esc declines.
   */
  requestSecretInput(request: SecretInputRequest): Effect.Effect<SecretInputOutcome, never> {
    return Effect.callback((resume) => {
      // Badge the tab; the prompt names the ask, never the value typed.
      reportProgramStatus({ state: "blocked", kind: "auth", msg: request.prompt });
      if (this.notificationService) {
        Effect.runFork(
          this.notificationService
            .notify("Agent is asking for a secret", { title: "Jazz Input Required", sound: true })
            .pipe(
              Effect.catch((error) =>
                Effect.sync(() =>
                  logWarning("Secret request notification failed", {
                    errorType: errorTypeOf(error),
                  }),
                ),
              ),
            ),
        );
      }
      const separator = chalk.dim(separatorLine(50));
      store.printOutput({ type: "log", message: `\n${separator}`, timestamp: new Date() });
      store.printOutput({
        type: "log",
        message: `${CHALK_THEME.primary("🔒")} ${chalk.bold(request.prompt)}`,
        timestamp: new Date(),
      });
      store.printOutput({
        type: "log",
        message: chalk.dim("Typed hidden and kept only for this run. Esc to decline."),
        timestamp: new Date(),
      });
      store.printOutput({ type: "log", message: separator, timestamp: new Date() });
      store.setPrompt({
        type: "password",
        message: request.prompt,
        options: { conceal: true },
        resolve: (value: unknown) => {
          const typed = typeof value === "string" ? value : "";
          store.setPrompt(null);
          store.printOutput({
            type: "log",
            message:
              typed.length > 0
                ? `${chalk.dim("Secret held as")} ${redactionPlaceholder(request.name)}`
                : chalk.dim("No secret typed."),
            timestamp: new Date(),
          });
          resume(
            Effect.succeed(
              typed.length > 0 ? { kind: "provided", value: typed } : { kind: "declined" },
            ),
          );
        },
        reject: () => {
          store.setPrompt(null);
          store.printOutput({
            type: "log",
            message: chalk.dim("Declined."),
            timestamp: new Date(),
          });
          resume(Effect.succeed({ kind: "declined" }));
        },
      });
    });
  }

  requestFilePicker(request: FilePickerRequest): Effect.Effect<string, never> {
    return Effect.callback((resume) => {
      // Badge the tab; the picker's own message is what a badge can show.
      reportProgramStatus({ state: "blocked", kind: "question", msg: request.message });
      // Show the file picker prompt
      const separator = chalk.dim(separatorLine(50));
      store.printOutput({
        type: "log",
        message: `\n${separator}`,
        timestamp: new Date(),
      });
      store.printOutput({
        type: "log",
        message: `${CHALK_THEME.primary("📁")} ${chalk.bold(request.message)}`,
        timestamp: new Date(),
      });
      store.printOutput({
        type: "log",
        message: separator,
        timestamp: new Date(),
      });

      // Set up file picker prompt
      store.setPrompt({
        type: "filepicker",
        message: request.message,
        options: {
          basePath: request.basePath ?? process.cwd(),
          extensions: request.extensions,
          includeDirectories: request.includeDirectories,
        },
        resolve: (value: unknown) => {
          const selectedPath = String(value);
          const rawMsg = `${chalk.dim("Selected:")} ${CHALK_THEME.success(selectedPath)}`;
          store.printOutput({
            type: "log",
            message: rawMsg,
            timestamp: new Date(),
          });
          store.setPrompt(null);
          store.setApprovalRequest(null);
          resume(Effect.succeed(selectedPath));
        },
        reject: () => {
          store.setPrompt(null);
          store.setApprovalRequest(null);
          resume(Effect.succeed("")); // Return empty on cancel
        },
      });
    });
  }
}

export const InkPresentationServiceLayer = Layer.effect(
  PresentationServiceTag,
  Effect.gen(function* () {
    const configServiceOption = yield* Effect.serviceOption(AgentConfigServiceTag);
    const displayConfig = Option.isSome(configServiceOption)
      ? resolveDisplayConfig(yield* configServiceOption.value.appConfig)
      : DEFAULT_DISPLAY_CONFIG;

    // Get notification service if available
    const notificationServiceOption = yield* Effect.serviceOption(NotificationServiceTag);
    const notificationService = Option.isSome(notificationServiceOption)
      ? notificationServiceOption.value
      : null;

    return new InkPresentationService(displayConfig, notificationService);
  }),
);
