/**
 * Owns the canonical semantic presentation document and interactive state.
 * Producers commit facts before layout; durable readers use getDocumentSnapshot.
 * The fullscreen adapter observes coherent getPresentationSnapshot revisions,
 * while classic Ink consumes disposable append-only projections. Prompt and
 * approval continuations stay on the write side and never enter source content.
 */

import { logDebug } from "@jazz/adapters/logger";
import type { EphemeralRegionOptions, LlmRetryNotice } from "@jazz/core/interfaces/presentation";
import type { SkillMetadata } from "@jazz/core/skills/skill-service";
import type {
  PresentationContent,
  PresentationDocument,
  PresentationEntry,
} from "@jazz/core/types/presentation-content";
import type { ToolRiskLevel } from "@jazz/core/types/tools";
import { useSyncExternalStore } from "react";
import { isActivityEqual, type ActivityState } from "./activity-state";
import {
  createClassicProjection,
  type PendingStream,
  type StreamKind,
} from "./adapters/terminal-output-adapter";
import type { CommandPanel, CommandPanelEntry } from "./command-panel";
import {
  appendDocumentEntries,
  insertBeforeDocumentStream,
  appendDocumentStream,
  settleDocumentStream,
  contentFromOutput,
  createDocument,
  findDocumentEntry,
  lastDocumentEntry,
  replaceDocumentEntry,
  transcriptDocument,
  type TranscriptDocument,
} from "./document";
import type { LocalModelHosts } from "./local-model-hosts";
import {
  EMPTY_QUEUE_ENTRIES,
  hasSteering,
  isQueuedCommand,
  queueText,
  takeNextTurn,
  takeSteering,
  type QueueEntry,
  type QueueLane,
} from "./message-queue";
import { sameBackgroundItems, type BackgroundItem } from "./models/background-work";
import { SnapshotSet } from "./snapshot-set";
import {
  appendToSubagentRun,
  finishSubagentRun,
  finishSubagentTool,
  openSubagentRun,
  startSubagentTool,
  recordParentSteer,
  steerSubagentRun,
  takeSubagentMessages,
  type SubagentChannel,
  type SubagentRun,
  type SubagentStatus,
} from "./subagent-runs";
import { createStreamPacer, type StreamPacer } from "./text/stream-pacer";
import { addThoughtStep, NO_THOUGHT, thoughtText, type TurnThought } from "./turn-thought";
import type { OutputEntry, OutputEntryWithId, PromptState } from "./types";

type ModeSwitchHandler = (mode: "safe" | "yolo") => void;

const EMPTY_STREAM = "";
const EMPTY_OUTPUT_ENTRIES: readonly OutputEntryWithId[] = [];
const EMPTY_REGIONS: readonly EphemeralRegion[] = [];
const EMPTY_SUBAGENT_RUNS: readonly SubagentRun[] = [];

/** Finished runs kept for `/subagents`; the oldest go first. Each holds up to 1,000 log entries. */
export const MAX_FINISHED_SUBAGENT_RUNS = 50;
const EMPTY_CONNECTORS: ReadonlyMap<string, ConnectorStatus> = new Map();
const EMPTY_RUN_STATS: RunStats = {};
const EMPTY_BACKGROUND_ITEMS: readonly BackgroundItem[] = [];

interface ExpandableDiffPayload {
  readonly fullDiff: string;
  readonly timestamp: number;
}

export type EphemeralKind = "reasoning" | "subagent";

export type EphemeralRegionId = string;

export interface EphemeralRegion {
  readonly id: EphemeralRegionId;
  readonly kind: EphemeralKind;
  readonly label: string;
  readonly startedAt: number;
  readonly tail: readonly string[];
  readonly maxLines: number;
  /** A sub-agent that keeps working after the turn that started it ends. */
  readonly outlivesTurn?: boolean;
}

export interface ExpandableReasoning {
  readonly fullText: string;
  readonly label: string;
  readonly durationMs: number;
  /** How many reasoning steps of a turn this stands for. */
  readonly steps?: number;
  readonly tokens?: number;
  readonly entryId?: string;
  readonly entryIds?: readonly string[];
}

const MAX_EXPANDABLE_REASONING = 20;

const MAX_INPUT_HISTORY = 100;

export interface CollapseEphemeralSummary {
  readonly line?: string;
  readonly fullText?: string;
  readonly durationMs: number;
  readonly tokens?: number;
  /** How a sub-agent region ended. Absent means it completed. */
  readonly status?: Exclude<SubagentStatus, "running">;
}

export type ConnectorStatus = "live" | "renew" | "offline";

/**
 * A menu the app is waiting on, published as data rather than as a rendered tree.
 *
 * Continuations stay on the write side (`completePrompt`). Putting `onSelect` /
 * `onExit` on the snapshot would smuggle closures through a contract two
 * renderers share, and the second renderer would still have nothing it can
 * serialize or replay.
 */
export interface ActiveMenuOption {
  readonly label: string;
  readonly value: string;
  /** A few words shown beside the label, such as a setting's current value. */
  readonly hint?: string;
}

/** A slash command home's composer runs, such as `/resume`. */
export interface ActiveHomeCommand {
  /** Without the slash. */
  readonly name: string;
  readonly description: string;
  readonly value: string;
}

/** One row of the first-run list: an action and the value home answers with. */
export interface ActiveHomeAction {
  readonly label: string;
  readonly value: string;
}

/** An agent home offers to start a conversation with. */
export interface ActiveHomeAgent {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly persona: string;
  /** When it was last in a conversation, already worded: "2h ago". Absent when never. */
  readonly lastUsed?: string;
}

/** A conversation whose goal or loop is blocked on you. */
export interface ActiveHomeWaiting {
  readonly key: string;
  readonly value: string;
  /** What it is about, in words. */
  readonly title: string;
  readonly agent: string;
  readonly reason: "question" | "approval" | "review" | "stopped";
  /** Relative age, already worded: "1d ago". */
  readonly age: string;
  /** The question, or the decision it needs. */
  readonly detail?: string;
}

/** Something the first-run screen found already set up on this machine. */
export interface ActiveHomeDetection {
  readonly label: string;
  readonly detail: string;
}

/**
 * The home screen as data. The renderer owns which agent is chosen and what is typed, and
 * answers with the chosen agent and the text; the actions are addressed by key.
 */
export interface ActiveHome {
  readonly kind: "home";
  /** Identifies one showing of home. A refresh keeps it, so the choice and the typing survive. */
  readonly shownAt: number;
  /** The recent agents, most recent first. */
  readonly agents: readonly ActiveHomeAgent[];
  /** Every agent, for the "all N" hint. */
  readonly agentCount: number;
  /** The agent chosen when home opens; the first offered when absent. */
  readonly targetAgentId?: string;
  /** Text to put back in the composer, after the agent picker. */
  readonly draft?: string;
  readonly waiting: readonly ActiveHomeWaiting[];
  /** What `/` offers in the composer. */
  readonly commands: readonly ActiveHomeCommand[];
  /** A readiness problem, shown on the right of the footer with the command that fixes it. */
  readonly warning?: { readonly text: string; readonly fix: string };
  /** Present when there is no agent yet: what setup found, and what to do about it. */
  readonly firstRun?: {
    readonly detected: readonly ActiveHomeDetection[];
    readonly actions: readonly ActiveHomeAction[];
  };
}

export interface ActiveAgentChoice {
  readonly id: string;
  readonly name: string;
  readonly model: string;
  readonly persona: string;
  readonly description?: string;
  readonly lastUsed?: boolean;
}

export interface ActiveWizardMenu {
  readonly kind: "menu";
  readonly title?: string;
  readonly options: readonly ActiveMenuOption[];
}

export interface ActiveAgentMenu {
  readonly kind: "agents";
  readonly title: string;
  readonly action: string;
  readonly agents: readonly ActiveAgentChoice[];
  readonly initialIndex?: number;
}

/** Read-only agent configuration, projected to safe display rows by the wizard. */
export interface ActiveAgentDetails {
  readonly kind: "agent-details";
  readonly name: string;
  readonly fields: readonly {
    readonly section: string;
    readonly label: string;
    readonly value: string;
  }[];
}

/** Skill catalog presented as a searchable, read-only terminal surface. */
export interface ActiveSkillMenu {
  readonly kind: "skills";
  readonly skills: readonly SkillMetadata[];
}

export type ActiveMenu =
  ActiveHome | ActiveWizardMenu | ActiveAgentMenu | ActiveAgentDetails | ActiveSkillMenu;

/** Discriminated surface a renderer paints in place of the chat transcript. */
export type SurfaceIntent = ActiveMenu;

/** How a renderer answers the surface currently published on the store. */
export type PromptResult =
  /** `text` carries what was typed with the choice, such as home's first message. */
  | { readonly kind: "select"; readonly value: string; readonly text?: string }
  | { readonly kind: "exit" };

export interface CurrentConversation {
  readonly agentId: string;
  readonly conversationId: string;
}

export interface PendingApproval {
  readonly toolName: string;
  readonly executeToolName: string;
  readonly message: string;
  readonly args: Record<string, unknown>;
  readonly previewDiff?: string;
  /** What approving concretely does, with real numbers (`214 files, 1.3 GB`). */
  readonly impact?: string;
  readonly riskLevel?: ToolRiskLevel;
  /** A caution the card shows even when it replaces the tool's prose (untrusted content read this run). */
  readonly warning?: string;
  /** The argument `e` lets a person rewrite before accepting. */
  readonly editableArg?: string;
}

export interface RunStats {
  readonly agentName?: string;
  readonly model?: string;
  readonly provider?: string;
  /** Reasoning effort the conversation runs at, e.g. `medium`; unset when reasoning is off. */
  readonly reasoning?: string | undefined;
  /** Resolved endpoint hosts for the conversation's local model providers. */
  readonly localModelHosts?: LocalModelHosts;
  readonly tokensInContext?: number;
  readonly maxContextTokens?: number;
  /** Session-cumulative billed prompt tokens. Distinct from `tokensInContext`. */
  readonly promptTokens?: number;
  /** Session-cumulative billed completion tokens. */
  readonly completionTokens?: number;
  readonly costUSD?: number;
}

export interface OutputSnapshot {
  readonly entries: readonly OutputEntryWithId[];
  readonly pending: PendingStream | null;
  readonly streaming: string;
  readonly staticGeneration: number;
}

export interface SessionSnapshot {
  readonly activity: ActivityState;
  readonly runStats: RunStats;
  readonly workingDirectory: string | null;
  readonly currentConversation: CurrentConversation | null;
  readonly chatBusy: boolean;
  readonly isYolo: boolean;
  /** Waits and jobs still running for this conversation once the turn has ended. */
  readonly backgroundItems: readonly BackgroundItem[];
  /** Compaction memory passes still running in this process. */
  readonly memoryPassesRunning: number;
  readonly connectors: ReadonlyMap<string, ConnectorStatus>;
  readonly interruptHandler: (() => void) | null;
  /** Ctrl+B: detach the in-flight tool call into the background instead of killing it. */
  readonly backgroundHandler: (() => void) | null;
  readonly approvalRequest: PendingApproval | null;
  readonly activeMenu: ActiveMenu | null;
  /** A read-only command's answer, centered over the chat until Esc. */
  readonly commandPanel: CommandPanel | null;
  readonly modeToast: string | null;
  /** A model call that failed and is scheduled to be tried again. Cleared once the model answers. */
  readonly retryNotice: RetryNotice | null;
  /** When the current turn started, for "stopped by you after 6.2s"; null between turns. */
  readonly busySince: number | null;
}

/** A scheduled retry, with the wall-clock time it will be sent so a countdown stays true. */
export interface RetryNotice extends LlmRetryNotice {
  readonly retryAt: number;
}

export interface PromptSnapshot {
  readonly prompt: PromptState | null;
  readonly messageQueue: readonly QueueEntry[];
}

export interface EphemeralSnapshot {
  readonly regions: readonly EphemeralRegion[];
  readonly expandableReasoning: ExpandableReasoning | null;
}

export interface SubagentsSnapshot {
  /** This turn's sub-agents in spawn order, finished ones included, plus any still running from earlier turns. */
  readonly runs: readonly SubagentRun[];
}

const INITIAL_OUTPUT: OutputSnapshot = {
  entries: EMPTY_OUTPUT_ENTRIES,
  pending: null,
  streaming: EMPTY_STREAM,
  staticGeneration: 0,
};

const INITIAL_SESSION: SessionSnapshot = {
  activity: { phase: "idle" },
  runStats: EMPTY_RUN_STATS,
  workingDirectory: null,
  currentConversation: null,
  chatBusy: false,
  isYolo: false,
  backgroundItems: EMPTY_BACKGROUND_ITEMS,
  memoryPassesRunning: 0,
  connectors: EMPTY_CONNECTORS,
  interruptHandler: null,
  backgroundHandler: null,
  approvalRequest: null,
  activeMenu: null,
  commandPanel: null,
  modeToast: null,
  retryNotice: null,
  busySince: null,
};

const INITIAL_PROMPT: PromptSnapshot = {
  prompt: null,
  messageQueue: EMPTY_QUEUE_ENTRIES,
};

const INITIAL_EPHEMERAL: EphemeralSnapshot = {
  regions: EMPTY_REGIONS,
  expandableReasoning: null,
};

const INITIAL_SUBAGENTS: SubagentsSnapshot = {
  runs: EMPTY_SUBAGENT_RUNS,
};

class StoreSlice<T> {
  private snapshot: T;
  private readonly listeners = new Set<() => void>();

  constructor(initial: T) {
    this.snapshot = initial;
  }

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  getSnapshot = (): T => this.snapshot;

  notify(): void {
    for (const listener of this.listeners) {
      listener();
    }
  }

  set(next: T, notify = true): void {
    if (Object.is(this.snapshot, next)) {
      return;
    }
    this.snapshot = next;
    if (notify) {
      this.notify();
    }
  }
}

function patchSlice<T extends object>(slice: StoreSlice<T>, patch: Partial<T>): void {
  const previous = slice.getSnapshot();
  let changed = false;
  for (const key of Object.keys(patch) as (keyof T)[]) {
    if (!Object.is(previous[key], patch[key])) {
      changed = true;
      break;
    }
  }
  if (!changed) {
    return;
  }
  slice.set({ ...previous, ...patch });
}

export interface PresentationSnapshot {
  readonly revision: number;
  /** Mounted-view lifetime; replacements retire it even when source IDs are reused. */
  readonly documentGeneration: number;
  readonly document: PresentationDocument;
  readonly session: SessionSnapshot;
  readonly ephemeral: EphemeralSnapshot;
  readonly subagents: SubagentsSnapshot;
  readonly expandedReasoningIds: ReadonlySet<string>;
  readonly expandedReceiptIds: ReadonlySet<string>;
  readonly liveReasoningIds: ReadonlySet<string>;
  readonly streamReveal: { readonly id: string; readonly length: number } | null;
}

export class UIStore {
  private readonly output = new StoreSlice<OutputSnapshot>(INITIAL_OUTPUT);
  private readonly session = new StoreSlice<SessionSnapshot>(INITIAL_SESSION);
  private readonly prompt = new StoreSlice<PromptSnapshot>(INITIAL_PROMPT);
  private readonly ephemeral = new StoreSlice<EphemeralSnapshot>(INITIAL_EPHEMERAL);
  private readonly subagents = new StoreSlice<SubagentsSnapshot>(INITIAL_SUBAGENTS);

  private readonly sourceNamespace = crypto.randomUUID();
  private document: TranscriptDocument = createDocument("session:0", 0, []);
  private documentGeneration = 0;
  private classicProjection: ReturnType<typeof createClassicProjection> | undefined;
  private classicDirty = false;
  private classicSubscribers = 0;
  private classicNotificationPending = false;
  private readonly expandedReasoningIds = new SnapshotSet<string>();
  private readonly expandedReceiptIds = new SnapshotSet<string>();
  private readonly liveReasoningIds = new SnapshotSet<string>();
  private turnThoughtIds: string[] = [];
  /** Reasoning the classic scrollback printed again on request, oldest first. */
  private reasoningReplays: readonly OutputEntryWithId[] = [];
  private readonly deferredReasoningIds = new SnapshotSet<string>();
  private streamReveal: { readonly id: string; readonly length: number } | null = null;
  private presentationRevision = 0;
  private presentationCommitting = false;
  private presentationCommitScheduled = false;
  private presentationSnapshot!: PresentationSnapshot;
  private readonly presentationListeners = new Set<() => void>();

  constructor() {
    for (const slice of [this.session, this.ephemeral, this.subagents]) {
      slice.subscribe(this.schedulePresentationCommit);
    }
    this.commitPresentation();
  }

  private schedulePresentationCommit = (): void => {
    if (this.presentationCommitScheduled || this.presentationCommitting) {
      return;
    }
    this.presentationCommitScheduled = true;
    queueMicrotask(() => {
      if (this.presentationCommitScheduled) {
        this.commitPresentation();
      }
    });
  };

  private commitPresentation = (): void => {
    this.presentationCommitScheduled = false;
    this.presentationCommitting = true;
    this.doFlushBatch();
    this.presentationCommitting = false;
    this.presentationSnapshot = {
      revision: ++this.presentationRevision,
      documentGeneration: this.documentGeneration,
      document: this.document,
      session: this.session.getSnapshot(),
      ephemeral: this.ephemeral.getSnapshot(),
      subagents: this.subagents.getSnapshot(),
      expandedReasoningIds: this.expandedReasoningIds.snapshot(),
      expandedReceiptIds: this.expandedReceiptIds.snapshot(),
      liveReasoningIds: this.liveReasoningIds.snapshot(),
      streamReveal: this.streamReveal,
    };
    if (this.classicNotificationPending) {
      this.classicNotificationPending = false;
      if (this.classicSubscribers > 0) {
        if (this.classicDirty) {
          this.computeClassicProjection(true);
        } else {
          this.output.notify();
        }
      }
    }
    for (const listener of this.presentationListeners) {
      listener();
    }
  };

  subscribePresentation = (listener: () => void): (() => void) => {
    this.presentationListeners.add(listener);
    return () => this.presentationListeners.delete(listener);
  };

  getPresentationSnapshot = (): PresentationSnapshot => this.presentationSnapshot;
  /** Capture on presenter creation; replacing or clearing the document retires it. */
  captureDocumentLease = (): (() => boolean) => {
    const generation = this.documentGeneration;
    return () => generation === this.documentGeneration;
  };
  getDocumentSnapshot = (): PresentationDocument => this.document;
  isReasoningExpanded = (id: string): boolean => this.expandedReasoningIds.has(id);

  /** Replace source entries as one transaction; history never reprints rendered rows. */
  replaceDocument = (id: string, entries: readonly PresentationEntry[]): void => {
    this.streamPacer.reset();
    this.outputBatch = [];
    this.resetDocumentControls();
    this.documentGeneration += 1;
    this.publishDocument(createDocument(id, this.document.revision + 1, entries));
    this.commitPresentation();
  };

  printContent = (content: PresentationContent, id?: string): string =>
    this.printOutput({
      type: "log",
      message: content,
      timestamp: new Date(),
      ...(id === undefined ? {} : { id }),
    });
  private pinnedReasoningIds = new Set<EphemeralRegionId>();
  private collapseReasoning = true;
  private pendingOutputIdCounter = 0;
  private outputBatch: OutputEntryWithId[] = [];
  private batchFlushScheduled = false;
  private expandableDiff: ExpandableDiffPayload | null = null;
  private pendingReceiptDiffs = new Map<string, string>();
  private modeSwitchHandler: ModeSwitchHandler | null = null;
  private immediateCommandRunner: ((text: string) => boolean) | null = null;
  private commandPanelSerial = 0;
  private closedCommandPanel = 0;
  private sessionCostUSD = 0;
  private sessionPromptTokens = 0;
  private sessionCompletionTokens = 0;
  private expandableReasoningStack: ExpandableReasoning[] = [];
  private inputHistory: string[] = [];
  /** The chat prompt another prompt took the place of, shown again when that one closes. */
  private setAsideChatPrompt: PromptState | null = null;
  /** How to stop each running sub-agent whose region was opened with a way to cancel it. */
  private readonly subagentCancels = new Map<EphemeralRegionId, () => void>();
  private ephemeralRegions: Map<EphemeralRegionId, EphemeralRegion> = new Map();
  private ephemeralIdCounter = 0;
  private subagentRuns: Map<EphemeralRegionId, SubagentRun> = new Map();
  /** Finished runs a new turn took off the list; they stay in `subagentRuns` for `/subagents`. */
  private readonly delistedSubagentRunIds = new Set<EphemeralRegionId>();
  // A run may synchronously spawn nested runs. Interrupting only the top-most
  // callback leaves the parent waiting for (and potentially respawning) a child.
  // Keep the stack for scoped cleanup, but dispatch an interrupt to every active
  // run so Esc Esc always cancels the complete run tree.
  private interruptHandlerStack: Array<() => void> = [];
  private backgroundHandlerStack: Array<() => void> = [];
  private cancelBackgroundHandler: ((batchId: string) => void) | null = null;
  private promptContinuation: ((result: PromptResult) => void) | null = null;
  private rendererFallbackHandler: (() => void) | null = null;
  /**
   * Streamed text passes through here on its way into the scrollback, so both
   * renderers show it at the same reading pace. Off until a renderer that
   * someone watches turns it on; a screen reader, a pipe and the tests get
   * every delta the moment it arrives.
   */
  private readonly streamPacer: StreamPacer = createStreamPacer(
    () => {
      const entry = lastDocumentEntry(this.document);
      if (entry === undefined || entry.id !== this.document.streamingId) {
        return null;
      }
      return entry.content.kind === "agent"
        ? { id: entry.id, text: entry.content.markdown }
        : entry.content.kind === "reasoning"
          ? { id: entry.id, text: entry.content.text }
          : null;
    },
    (id, length) => {
      if (id !== this.document.streamingId) {
        return;
      }
      this.streamReveal = { id, length };
      this.refreshClassicProjection();
      this.schedulePresentationCommit();
    },
  );
  private streamPacingEnabled = false;
  /** Folded reasoning of the turn in progress, printed as one line when it settles. */
  private turnThought: TurnThought = NO_THOUGHT;
  private turnThoughtLabel = "Reasoning";
  private readerFollowing = true;

  subscribeOutput = (listener: () => void): (() => void) => {
    this.getOutputSnapshot();
    this.classicSubscribers += 1;
    const unsubscribe = this.output.subscribe(listener);
    return () => {
      this.classicSubscribers -= 1;
      unsubscribe();
    };
  };
  getOutputSnapshot = (): OutputSnapshot => {
    if (this.classicDirty) {
      this.computeClassicProjection(false);
    }
    return this.output.getSnapshot();
  };

  subscribeSession = (listener: () => void): (() => void) => this.session.subscribe(listener);
  getSessionSnapshot = (): SessionSnapshot => this.session.getSnapshot();

  subscribePrompt = (listener: () => void): (() => void) => this.prompt.subscribe(listener);
  getPromptSlice = (): PromptSnapshot => this.prompt.getSnapshot();

  subscribeEphemeral = (listener: () => void): (() => void) => this.ephemeral.subscribe(listener);
  getEphemeralSnapshot = (): EphemeralSnapshot => this.ephemeral.getSnapshot();

  subscribeSubagents = (listener: () => void): (() => void) => this.subagents.subscribe(listener);
  getSubagentsSnapshot = (): SubagentsSnapshot => this.subagents.getSnapshot();

  private publishDocument(next: PresentationDocument): void {
    if (Object.is(next, this.document)) {
      return;
    }
    this.document = transcriptDocument(next);
    this.refreshClassicProjection();
    this.schedulePresentationCommit();
  }

  private refreshClassicProjection(): void {
    this.classicDirty = true;
    if (this.classicSubscribers > 0) {
      this.classicNotificationPending = true;
      this.schedulePresentationCommit();
    }
  }

  private computeClassicProjection(notify: boolean): void {
    this.classicDirty = false;
    this.classicProjection ??= createClassicProjection();
    const projected = this.classicProjection(this.document, this.documentGeneration, {
      expandedReasoningIds: this.expandedReasoningIds.snapshot(),
      liveReasoningIds: this.liveReasoningIds.snapshot(),
      hiddenReasoningIds: this.deferredReasoningIds.snapshot(),
      streamReveal: this.streamReveal,
      replays: this.reasoningReplays,
    });
    this.output.set(
      {
        ...projected,
        streaming: projected.pending?.rawTail ?? "",
        staticGeneration: this.documentGeneration,
      },
      notify,
    );
  }

  private flushOutputBatch = (): void => {
    if (!this.batchFlushScheduled) {
      return;
    }
    this.batchFlushScheduled = false;
    this.doFlushBatch();
  };

  private doFlushBatch(): void {
    if (this.outputBatch.length === 0) {
      return;
    }
    // A printed entry comes after everything streamed before it, so paced
    // text still held back lands first.
    this.streamPacer.flush();
    const batch = this.outputBatch;
    this.outputBatch = [];
    this.publishDocument(
      appendDocumentEntries(
        settleDocumentStream(this.document),
        batch.map((entry) => ({
          id: entry.id,
          content: contentFromOutput(entry),
          timestamp: entry.timestamp.toISOString(),
        })),
      ),
    );
  }

  flushOutputBatchNow(): void {
    if (this.batchFlushScheduled) {
      this.batchFlushScheduled = false;
    }
    this.doFlushBatch();
  }

  printOutput = (entry: OutputEntry): string => {
    const id = entry.id ?? `queued-output-${this.sourceNamespace}-${++this.pendingOutputIdCounter}`;
    const entryWithId: OutputEntryWithId = entry.id
      ? (entry as OutputEntryWithId)
      : { ...entry, id };
    this.outputBatch.push(entryWithId);
    this.schedulePresentationCommit();
    if (!this.batchFlushScheduled) {
      this.batchFlushScheduled = true;
      queueMicrotask(this.flushOutputBatch);
    }
    return id;
  };

  private updateOutputEntry(id: string, patch: OutputEntry): void {
    this.publishDocument(
      replaceDocumentEntry(this.document, {
        id,
        content: contentFromOutput(patch),
        timestamp: patch.timestamp.toISOString(),
      }),
    );
  }

  /**
   * The theme picker is opened by the user beside whatever the session is doing, so a prompt
   * the session needs (a question, the next chat prompt) takes its place and dismisses it.
   *
   * The idle chat prompt can be taken over too: a sub-agent still working after the turn ended
   * may need an approval while the chat waits for the user. The chat prompt is set aside and
   * comes back when the prompt that took its place closes; a chat prompt opened while such a
   * question shows waits behind it the same way.
   */
  setPrompt = (nextPrompt: PromptState | null): void => {
    const displaced = this.prompt.getSnapshot().prompt;
    const answering = displaced !== null && displaced.type !== "chat" && displaced.type !== "theme";
    if (nextPrompt?.type === "chat" && answering) {
      // The question showing goes first; the chat prompt waits behind it.
      this.setAsideChatPrompt = nextPrompt;
      return;
    }
    let shown = nextPrompt;
    if (nextPrompt !== null && displaced?.type === "chat" && nextPrompt !== displaced) {
      this.setAsideChatPrompt = displaced;
    } else if (nextPrompt === null && displaced?.type !== "chat" && this.setAsideChatPrompt) {
      shown = this.setAsideChatPrompt;
      this.setAsideChatPrompt = null;
    } else if (nextPrompt?.type === "chat") {
      this.setAsideChatPrompt = null;
    }
    patchSlice(this.prompt, { prompt: shown });
    if (displaced?.type === "theme" && shown !== null && shown !== displaced) {
      displaced.reject?.();
    }
  };

  /** Close `prompt` without an answer, whether it is showing or set aside. */
  withdrawPrompt = (prompt: PromptState): void => {
    if (this.setAsideChatPrompt === prompt) {
      this.setAsideChatPrompt = null;
      return;
    }
    if (this.prompt.getSnapshot().prompt === prompt) {
      patchSlice(this.prompt, { prompt: null });
    }
  };

  setActivity = (activity: ActivityState): void => {
    if (isActivityEqual(this.session.getSnapshot().activity, activity)) {
      return;
    }
    patchSlice(this.session, { activity });
  };

  setCurrentConversation = (conversation: CurrentConversation | null): void => {
    patchSlice(this.session, { currentConversation: conversation });
  };

  setWorkingDirectory = (workingDirectory: string | null): void => {
    patchSlice(this.session, { workingDirectory });
  };

  resetRunStats = (initial: RunStats = EMPTY_RUN_STATS): void => {
    this.sessionCostUSD = 0;
    this.sessionPromptTokens = initial.promptTokens ?? 0;
    this.sessionCompletionTokens = initial.completionTokens ?? 0;
    patchSlice(this.session, { runStats: initial });
  };

  addSessionCostUSD = (deltaUSD: number): void => {
    if (!Number.isFinite(deltaUSD) || deltaUSD < 0) {
      return;
    }
    this.sessionCostUSD += deltaUSD;
    this.updateRunStats({ costUSD: this.sessionCostUSD });
  };

  addSessionUsage = (usage: {
    readonly promptTokens: number;
    readonly completionTokens: number;
  }): void => {
    if (!usage.promptTokens && !usage.completionTokens) {
      return;
    }
    this.sessionPromptTokens += usage.promptTokens;
    this.sessionCompletionTokens += usage.completionTokens;
    this.updateRunStats({
      promptTokens: this.sessionPromptTokens,
      completionTokens: this.sessionCompletionTokens,
    });
  };

  updateRunStats = (patch: Partial<RunStats>): void => {
    const previous = this.session.getSnapshot().runStats;
    const next: RunStats = { ...previous, ...patch };
    let changed = false;
    for (const key of Object.keys(patch) as (keyof RunStats)[]) {
      if (previous[key] !== next[key]) {
        changed = true;
        break;
      }
    }
    if (!changed) {
      return;
    }
    patchSlice(this.session, { runStats: next });
  };

  setInterruptHandler = (handler: (() => void) | null): void => {
    if (handler === null) {
      this.interruptHandlerStack.pop();
    } else {
      this.interruptHandlerStack.push(handler);
    }
    const handlers = this.interruptHandlerStack.slice();
    const interrupt =
      handlers.length === 0
        ? null
        : handlers.length === 1
          ? handlers[0]!
          : (): void => {
              // Run newest first so the currently visible child is stopped
              // immediately, then propagate to its parent and any ancestors.
              for (let index = handlers.length - 1; index >= 0; index -= 1) {
                handlers[index]?.();
              }
            };
    patchSlice(this.session, { interruptHandler: interrupt });
  };

  setBackgroundHandler = (handler: (() => void) | null): void => {
    if (handler === null) {
      this.backgroundHandlerStack.pop();
    } else {
      this.backgroundHandlerStack.push(handler);
    }
    const top = this.backgroundHandlerStack[this.backgroundHandlerStack.length - 1] ?? null;
    patchSlice(this.session, { backgroundHandler: top });
  };

  /**
   * Queue a message behind the running turn. A `followup` waits for the turn to end and runs as
   * a turn of its own; a command always keeps the `steer` lane, since it runs alone either way.
   */
  appendToQueue = (text: string, lane: QueueLane = "steer"): void => {
    if (text.length === 0) {
      return;
    }
    const entry: QueueEntry = { text, lane: isQueuedCommand(text) ? "steer" : lane };
    const messageQueue = [...this.prompt.getSnapshot().messageQueue, entry];
    patchSlice(this.prompt, { messageQueue });
    const session = this.session.getSnapshot();
    logDebug("Message queued", {
      lane: entry.lane,
      command: isQueuedCommand(text),
      queuedMessages: messageQueue.length,
      runActive: session.chatBusy,
      conversationId: session.currentConversation?.conversationId ?? null,
    });
  };

  peekQueue = (): string => queueText(this.prompt.getSnapshot().messageQueue);

  takeQueue = (): string => {
    const queue = this.prompt.getSnapshot().messageQueue;
    if (queue.length === 0) {
      return "";
    }
    patchSlice(this.prompt, { messageQueue: EMPTY_QUEUE_ENTRIES });
    return queueText(queue);
  };

  /**
   * Pop the steering messages a running turn picks up: `steer` entries ahead of the first
   * slash/shell command. Follow-ups and commands stay queued, so a command is never injected
   * into the model conversation as text and a follow-up never redirects the run.
   */
  takeQueuedProse = (): readonly string[] => {
    const { taken, rest } = takeSteering(this.prompt.getSnapshot().messageQueue);
    if (taken.length === 0) {
      return taken;
    }
    patchSlice(this.prompt, { messageQueue: rest });
    return taken;
  };

  /** Whether `takeQueuedProse` has something to deliver to a running turn. */
  hasQueuedProse = (): boolean => hasSteering(this.prompt.getSnapshot().messageQueue);

  /** Calls `listener` once `hasQueuedProse` is true, at once when it already is; returns a cancel. */
  onceQueuedProse = (listener: () => void): (() => void) => {
    if (this.hasQueuedProse()) {
      listener();
      return () => {};
    }
    const unsubscribe = this.prompt.subscribe(() => {
      if (this.hasQueuedProse()) {
        unsubscribe();
        listener();
      }
    });
    return unsubscribe;
  };

  /**
   * Pop the next turn between turns: a command or follow-up at the head runs alone, otherwise
   * the leading run of steering messages is sent as one combined message.
   */
  takeQueuedTurn = (): readonly string[] => {
    const { taken, rest } = takeNextTurn(this.prompt.getSnapshot().messageQueue);
    if (taken.length === 0) {
      return taken;
    }
    patchSlice(this.prompt, { messageQueue: rest });
    return taken;
  };

  clearQueue = (): void => {
    if (this.prompt.getSnapshot().messageQueue.length === 0) {
      return;
    }
    patchSlice(this.prompt, { messageQueue: EMPTY_QUEUE_ENTRIES });
  };

  /**
   * Set when the user asks to flush the queue into the running chat immediately
   * (Esc with queued messages during a run). The chat loop reads and clears this
   * on its next turn so the queued entries are drained even though the prior turn
   * ended in an interrupt, which would otherwise seed them for re-editing.
   */
  private flushQueueRequested = false;

  requestFlushQueue = (): void => {
    this.flushQueueRequested = true;
  };

  consumeFlushQueue = (): boolean => {
    const requested = this.flushQueueRequested;
    this.flushQueueRequested = false;
    return requested;
  };

  /**
   * A turn starting or ending also ends any retry wait: the notice is cleared only by the
   * model streaming again, so a turn that failed or was cancelled while retrying would
   * otherwise bring its old countdown back on the next send.
   */
  setChatBusy = (busy: boolean): void => {
    if (busy && !this.session.getSnapshot().chatBusy) {
      this.delistFinishedSubagentRuns();
    }
    const snapshot = this.session.getSnapshot();
    patchSlice(this.session, {
      chatBusy: busy,
      busySince: busy ? (snapshot.busySince ?? Date.now()) : null,
      retryNotice: null,
    });
  };

  setExpandableDiff = (fullDiff: string): void => {
    this.expandableDiff = { fullDiff, timestamp: Date.now() };
  };
  getExpandableDiff = (): ExpandableDiffPayload | null => {
    return this.expandableDiff;
  };

  clearExpandableDiff = (): void => {
    this.expandableDiff = null;
  };

  /**
   * A write/edit receipt's full diff, held until its card is answered. The
   * receipt itself cannot carry the text: the tool only sees the result after
   * the approval decision, so it arrives late. Both interfaces read it when
   * the receipt settles; nothing else may touch these ids.
   */
  setPendingReceiptDiff = (toolCallId: string, diffText: string): void => {
    this.pendingReceiptDiffs.set(toolCallId, diffText);
  };

  takePendingReceiptDiff = (toolCallId: string): string | undefined => {
    const diffText = this.pendingReceiptDiffs.get(toolCallId);
    if (diffText === undefined) {
      return undefined;
    }
    this.pendingReceiptDiffs.delete(toolCallId);
    return diffText;
  };

  clearPendingReceiptDiff = (toolCallId: string): void => {
    this.pendingReceiptDiffs.delete(toolCallId);
  };

  /**
   * Ctrl+E: expand the most recent settled write/edit receipt's full diff in
   * place (or collapse it). Walks back through older receipts when the newest
   * is already expanded, the way Ctrl+R walks the reasoning blocks. Returns
   * false when no receipt carries a diff to expand.
   */
  toggleLastReceiptDiff = (): boolean => {
    const candidates = this.document.entries
      .filter(
        (entry) =>
          entry.content.kind === "tool" &&
          typeof entry.content.receipt.diffText === "string" &&
          entry.content.receipt.diffText.length > 0,
      )
      .map((entry) => entry.id);
    for (const id of candidates.reverse()) {
      const expanded = !this.expandedReceiptIds.has(id);
      if (expanded) {
        this.expandedReceiptIds.add(id);
      } else {
        this.expandedReceiptIds.delete(id);
      }
      this.refreshClassicProjection();
      this.schedulePresentationCommit();
      return true;
    }
    return false;
  };

  /**
   * Ctrl+O's in-place expansion: the newest settled receipt whose output is longer than the
   * one-line preview it shows (a shell command's full output) opens under that receipt;
   * pressing again closes it. Returns false when no receipt has more output to show.
   */
  toggleLastReceiptOutput = (): boolean => {
    for (const entry of [...this.document.entries].reverse()) {
      if (entry.content.kind !== "tool") {
        continue;
      }
      const { detail, outputPreview } = entry.content.receipt;
      if (detail === undefined || outputPreview === undefined) {
        continue;
      }
      if (detail.trim() === outputPreview.trim()) {
        continue;
      }
      if (this.expandedReceiptIds.has(entry.id)) {
        this.expandedReceiptIds.delete(entry.id);
      } else {
        this.expandedReceiptIds.add(entry.id);
      }
      this.refreshClassicProjection();
      this.schedulePresentationCommit();
      return true;
    }
    return false;
  };

  /**
   * The newest settled write/edit receipt's full diff, for the classic
   * scrollback to append below the transcript. Unaffected by later tool
   * results, because the diff rides on the receipt itself.
   */
  latestReceiptDiffText = (): string | undefined => {
    let latest: string | undefined;
    for (const entry of this.document.entries) {
      if (entry.content.kind !== "tool") {
        continue;
      }
      if (
        typeof entry.content.receipt.diffText === "string" &&
        entry.content.receipt.diffText.length > 0
      ) {
        latest = entry.content.receipt.diffText;
      }
    }
    return latest;
  };

  registerModeSwitchHandler = (handler: ModeSwitchHandler | null): void => {
    this.modeSwitchHandler = handler;
  };

  canSwitchToYolo = (): boolean => this.modeSwitchHandler !== null && !this.getModeIsYolo();

  requestModeSwitch = (mode: "safe" | "yolo"): void => {
    if (this.modeSwitchHandler) {
      this.modeSwitchHandler(mode);
    }
  };

  toggleMode = (): void => {
    const nextMode = this.session.getSnapshot().isYolo ? "safe" : "yolo";
    patchSlice(this.session, { isYolo: !this.session.getSnapshot().isYolo });
    this.requestModeSwitch(nextMode);
  };

  setModeIsYolo = (isYolo: boolean): void => {
    patchSlice(this.session, { isYolo });
  };

  getModeIsYolo = (): boolean => this.session.getSnapshot().isYolo;

  setBackgroundItems = (backgroundItems: readonly BackgroundItem[]): void => {
    if (sameBackgroundItems(this.session.getSnapshot().backgroundItems, backgroundItems)) {
      return;
    }
    patchSlice(this.session, { backgroundItems });
  };

  setMemoryPassesRunning = (memoryPassesRunning: number): void => {
    if (this.session.getSnapshot().memoryPassesRunning === memoryPassesRunning) {
      return;
    }
    patchSlice(this.session, { memoryPassesRunning });
  };

  /** Registered by the chat for its lifetime; stops one pending wait or job by batch id. */
  setBackgroundCancelHandler = (handler: ((batchId: string) => void) | null): void => {
    this.cancelBackgroundHandler = handler;
  };

  cancelBackgroundItem = (batchId: string): void => {
    this.cancelBackgroundHandler?.(batchId);
  };

  showModeToast = (message: string): void => {
    patchSlice(this.session, { modeToast: message });
  };

  clearModeToast = (): void => {
    patchSlice(this.session, { modeToast: null });
  };

  private publishEphemeralRegions(): void {
    const regions =
      this.ephemeralRegions.size === 0 ? EMPTY_REGIONS : Array.from(this.ephemeralRegions.values());
    patchSlice(this.ephemeral, { regions });
  }

  private setExpandableReasoning(value: ExpandableReasoning | null): void {
    patchSlice(this.ephemeral, { expandableReasoning: value });
  }

  /**
   * `agentRun` marks a region that tracks a delegated agent, which is what gets it a
   * row in the sub-agent list; internal steps such as compaction leave it out.
   */
  openEphemeral = (
    kind: EphemeralKind,
    label: string,
    maxLines: number,
    agentRun?: EphemeralRegionOptions["agentRun"],
  ): EphemeralRegionId => {
    const id = `eph-${this.sourceNamespace}-${++this.ephemeralIdCounter}`;
    const startedAt = Date.now();
    this.ephemeralRegions.set(id, {
      id,
      kind,
      label,
      startedAt,
      tail: [],
      maxLines,
      ...(agentRun?.outlivesTurn === true ? { outlivesTurn: true } : {}),
    });
    if (agentRun?.cancel !== undefined) {
      this.subagentCancels.set(id, agentRun.cancel);
    }
    if (kind === "reasoning") {
      this.liveReasoningIds.add(id);
      this.deferredReasoningIds.add(id);
      // A model can go back to thinking part-way through its answer. The answer is still one
      // message, so it stays one block: the reasoning goes in before it instead of ending it.
      this.flushOutputBatchNow();
      this.publishDocument(
        insertBeforeDocumentStream(this.document, {
          id,
          content: { kind: "reasoning", text: "", label },
          timestamp: new Date().toISOString(),
        }),
      );
    }
    this.publishEphemeralRegions();
    if (agentRun !== undefined) {
      this.subagentRuns.set(id, openSubagentRun(id, label, startedAt, agentRun));
      this.publishSubagentRuns();
    }
    return id;
  };

  appendEphemeral = (
    id: EphemeralRegionId,
    text: string,
    channel: SubagentChannel = "response",
  ): void => {
    if (text.length === 0) {
      return;
    }
    const region = this.ephemeralRegions.get(id);
    if (!region) {
      return;
    }

    const run = this.subagentRuns.get(id);
    if (run !== undefined) {
      this.subagentRuns.set(id, appendToSubagentRun(run, text, channel));
      this.publishSubagentRuns();
    }

    const incoming = text.split("\n");
    const merged = [...region.tail];
    if (merged.length > 0 && incoming.length > 0) {
      merged[merged.length - 1] = (merged[merged.length - 1] ?? "") + (incoming.shift() ?? "");
    }
    for (const line of incoming) {
      merged.push(line);
    }

    const trimmed =
      merged.length > region.maxLines ? merged.slice(merged.length - region.maxLines) : merged;

    if (region.kind === "reasoning") {
      const source = findDocumentEntry(this.document, id)?.content;
      const fullText = source?.kind === "reasoning" ? source.text + text : text;
      this.updateOutputEntry(id, {
        type: "streamContent",
        message: { kind: "reasoning", text: fullText, label: region.label },
        timestamp: new Date(),
      });
    }
    this.ephemeralRegions.set(id, { ...region, tail: trimmed });
    this.publishEphemeralRegions();
  };

  replaceEphemeral = (id: EphemeralRegionId, text: string): void => {
    const region = this.ephemeralRegions.get(id);
    if (!region) {
      return;
    }
    const lines = text.split("\n");
    const tail =
      lines.length > region.maxLines ? lines.slice(lines.length - region.maxLines) : lines;
    this.ephemeralRegions.set(id, { ...region, tail });
    this.publishEphemeralRegions();
  };

  setCollapseReasoning = (enabled: boolean): void => {
    this.collapseReasoning = enabled;
  };

  collapseEphemeral = (id: EphemeralRegionId, summary: CollapseEphemeralSummary): void => {
    const region = this.ephemeralRegions.get(id);
    if (!region) {
      return;
    }

    this.ephemeralRegions.delete(id);
    this.subagentCancels.delete(id);
    this.publishEphemeralRegions();
    this.finishSubagentRunWith(id, summary.status ?? "completed");

    const accepted = findDocumentEntry(this.document, id)?.content;
    const capturedText =
      summary.fullText?.trim() ||
      (accepted?.kind === "reasoning" ? accepted.text : region.tail.join("\n").trim());
    const pinned = this.pinnedReasoningIds.delete(id);
    const keepExpanded = pinned || !this.collapseReasoning;

    if (region.kind === "reasoning") {
      this.liveReasoningIds.delete(id);
      const source = findDocumentEntry(this.document, id)?.content;
      const text =
        summary.fullText?.trim() || (source?.kind === "reasoning" ? source.text : capturedText);
      this.updateOutputEntry(id, {
        type: "streamContent",
        message: {
          kind: "reasoning",
          text,
          label: region.label,
          durationMs: summary.durationMs,
          ...(summary.tokens === undefined ? {} : { tokens: summary.tokens }),
        },
        timestamp: new Date(),
      });
      this.turnThoughtIds.push(id);
      if (keepExpanded && capturedText.length > 0) {
        this.expandedReasoningIds.add(id);
        this.deferredReasoningIds.delete(id);
        this.refreshClassicProjection();
        this.schedulePresentationCommit();
        return;
      }
      // Folded reasoning waits for the turn to settle, so the turn gets one
      // line however many times it thought (settleTurnThought).
      this.turnThought = addThoughtStep(this.turnThought, {
        durationMs: summary.durationMs,
        text: capturedText,
        ...(summary.tokens !== undefined && { tokens: summary.tokens }),
      });
      this.turnThoughtLabel = region.label;
      return;
    }

    if (summary.line) {
      this.printOutput({
        type: "log",
        message: summary.line,
        timestamp: new Date(),
      });
      this.flushOutputBatchNow();
    }
  };

  /**
   * Print the turn's folded reasoning as one line, and make it the block ctrl+r
   * opens. Called when a turn ends however it ends: an answer, an error, or an
   * interrupt. A turn that did not think prints nothing.
   */
  settleTurnThought = (): void => {
    const thought = this.turnThought;
    this.turnThought = NO_THOUGHT;
    for (const id of this.turnThoughtIds) {
      this.deferredReasoningIds.delete(id);
    }
    this.refreshClassicProjection();
    if (thought.steps === 0) {
      this.turnThoughtIds = [];
      return;
    }
    const fullText = thoughtText(thought);
    const ids = this.turnThoughtIds;
    this.turnThoughtIds = [];
    const entryId = ids[0];
    const alreadyOpen = ids.every((id) => this.expandedReasoningIds.has(id));
    if (fullText.length > 0 && !alreadyOpen) {
      this.pushExpandableReasoning({
        fullText,
        label: this.turnThoughtLabel,
        durationMs: thought.durationMs,
        steps: thought.steps,
        ...(entryId === undefined ? {} : { entryId }),
        entryIds: ids,
        ...(thought.tokens !== undefined && { tokens: thought.tokens }),
      });
    }
  };

  pushInputHistory = (message: string): void => {
    const trimmed = message.trim();
    if (trimmed.length === 0) {
      return;
    }
    if (this.inputHistory.at(-1) === trimmed) {
      return;
    }
    this.inputHistory.push(trimmed);
    if (this.inputHistory.length > MAX_INPUT_HISTORY) {
      this.inputHistory.shift();
    }
  };

  getInputHistory = (): readonly string[] => this.inputHistory;

  /** Drops every recalled entry. Called when a different conversation hydrates. */
  clearInputHistory = (): void => {
    this.inputHistory = [];
  };

  private pushExpandableReasoning(value: ExpandableReasoning): void {
    this.expandableReasoningStack.push(value);
    if (this.expandableReasoningStack.length > MAX_EXPANDABLE_REASONING) {
      this.expandableReasoningStack.shift();
    }
    this.setExpandableReasoning(value);
  }

  /**
   * The turn was interrupted: every region it opened closes, and its thinking settles. A
   * sub-agent that outlives the turn keeps working, so its region stays open.
   */
  collapseAllEphemeral = (): void => {
    const closing = Array.from(this.ephemeralRegions.values()).filter(
      (region) => region.outlivesTurn !== true,
    );
    for (const region of closing) {
      this.finishSubagentRunWith(region.id, "interrupted");
    }
    for (const region of closing) {
      if (region.kind !== "reasoning") {
        continue;
      }
      const content = findDocumentEntry(this.document, region.id)?.content;
      if (content?.kind === "reasoning" && content.text.trim().length > 0) {
        this.collapseEphemeral(region.id, { durationMs: Date.now() - region.startedAt });
      } else {
        this.liveReasoningIds.delete(region.id);
        this.deferredReasoningIds.delete(region.id);
      }
    }
    if (closing.length > 0) {
      for (const region of closing) {
        this.ephemeralRegions.delete(region.id);
        this.subagentCancels.delete(region.id);
      }
      this.publishEphemeralRegions();
    }
    this.settleTurnThought();
  };

  /** Stop a running sub-agent from its list row. False when it has ended or cannot be stopped. */
  cancelSubagent = (id: EphemeralRegionId): boolean => {
    const cancel = this.subagentCancels.get(id);
    if (cancel === undefined || this.subagentRuns.get(id)?.status !== "running") {
      return false;
    }
    this.subagentCancels.delete(id);
    cancel();
    return true;
  };

  /** The list shows this turn's runs; a new turn delists the finished ones, which `/subagents` still reads. */
  private publishSubagentRuns(): void {
    this.evictOldestFinishedSubagentRuns();
    const visible = Array.from(this.subagentRuns.values()).filter(
      (run) => !this.delistedSubagentRunIds.has(run.id),
    );
    patchSlice(this.subagents, { runs: visible.length === 0 ? EMPTY_SUBAGENT_RUNS : visible });
  }

  private delistFinishedSubagentRuns(): void {
    let delisted = false;
    for (const run of this.subagentRuns.values()) {
      if (run.status !== "running" && !this.delistedSubagentRunIds.has(run.id)) {
        this.delistedSubagentRunIds.add(run.id);
        delisted = true;
      }
    }
    if (delisted) {
      this.publishSubagentRuns();
    }
  }

  private evictOldestFinishedSubagentRuns(): void {
    const finished = Array.from(this.subagentRuns.values()).filter(
      (run) => run.status !== "running",
    );
    for (const run of finished.slice(
      0,
      Math.max(0, finished.length - MAX_FINISHED_SUBAGENT_RUNS),
    )) {
      this.subagentRuns.delete(run.id);
      this.delistedSubagentRunIds.delete(run.id);
    }
  }

  /** Every run of this session, running and finished, in spawn order. */
  getAllSubagentRuns = (): readonly SubagentRun[] => Array.from(this.subagentRuns.values());

  /**
   * A message still pending when the sub-agent ends never reached it: the loop only
   * reads them between tool batches, and there will be no next batch. Saying so is
   * the difference between "it ignored me" and "it never heard me".
   */
  private finishSubagentRunWith(
    id: EphemeralRegionId,
    status: Exclude<SubagentStatus, "running">,
  ): void {
    const run = this.subagentRuns.get(id);
    if (run === undefined || run.status !== "running") {
      return;
    }
    const undelivered = run.pendingMessages.length;
    this.subagentRuns.set(id, finishSubagentRun(run, status, Date.now()));
    this.publishSubagentRuns();
    if (undelivered > 0) {
      this.printOutput({
        type: "warn",
        message:
          undelivered === 1
            ? `Your message to ${run.label} was not delivered: it finished before its next step.`
            : `${String(undelivered)} messages to ${run.label} were not delivered: it finished before its next step.`,
        timestamp: new Date(),
      });
    }
  }

  recordSubagentToolStart = (
    id: EphemeralRegionId,
    tool: { readonly toolCallId: string; readonly name: string; readonly args: string },
  ): void => {
    const run = this.subagentRuns.get(id);
    if (run === undefined) {
      return;
    }
    this.subagentRuns.set(id, startSubagentTool(run, tool));
    this.publishSubagentRuns();
  };

  recordSubagentToolEnd = (
    id: EphemeralRegionId,
    toolCallId: string,
    outcome: { readonly failed: boolean; readonly summary: string; readonly durationMs: number },
  ): void => {
    const run = this.subagentRuns.get(id);
    if (run === undefined) {
      return;
    }
    this.subagentRuns.set(id, finishSubagentTool(run, toolCallId, outcome));
    this.publishSubagentRuns();
  };

  /** Queue a message for a running sub-agent. False when it has finished or cannot take one. */
  sendSubagentMessage = (id: EphemeralRegionId, message: string): boolean => {
    const run = this.subagentRuns.get(id);
    if (run === undefined) {
      return false;
    }
    const next = steerSubagentRun(run, message);
    if (next === null) {
      return false;
    }
    this.subagentRuns.set(id, next);
    this.publishSubagentRuns();
    return true;
  };

  recordSubagentParentMessage = (id: EphemeralRegionId, message: string): void => {
    const text = message.trim();
    if (text.length === 0) {
      return;
    }
    this.appendEphemeral(id, `↳ parent: ${text}`, "tail");
    const run = this.subagentRuns.get(id);
    if (run === undefined) {
      return;
    }
    this.subagentRuns.set(id, recordParentSteer(run, text));
    this.publishSubagentRuns();
  };

  takeSubagentMessage = (id: EphemeralRegionId): string | undefined => {
    const run = this.subagentRuns.get(id);
    if (run === undefined) {
      return undefined;
    }
    const taken = takeSubagentMessages(run);
    if (taken.message === undefined) {
      return undefined;
    }
    this.subagentRuns.set(id, taken.run);
    this.publishSubagentRuns();
    return taken.message;
  };

  pinOpenReasoning = (): boolean => {
    let pinned = false;
    for (const region of this.ephemeralRegions.values()) {
      if (region.kind !== "reasoning") {
        continue;
      }
      this.pinnedReasoningIds.add(region.id);
      pinned = true;
    }
    return pinned;
  };

  // Ink's <Static> never repaints entries it has already emitted, so the
  // islands renderer must ask for "append": patching the collapsed stub
  // in place would change the store without changing the screen.
  /**
   * The fullscreen transcript folds a turn's reasoning as soon as each step
   * ends, but the turn only reaches the stack when it settles, so mid-turn
   * the newest folded line is opened from the turn's own ids first.
   */
  expandLastReasoning = (target: "in-place" | "append" = "in-place"): boolean => {
    if (target === "in-place") {
      const unsettled = this.turnThoughtIds.filter((id) => !this.expandedReasoningIds.has(id));
      if (unsettled.length > 0) {
        for (const id of unsettled) {
          this.expandedReasoningIds.add(id);
        }
        this.pinOpenReasoning();
        this.flushOutputBatchNow();
        this.refreshClassicProjection();
        this.schedulePresentationCommit();
        return true;
      }
    }
    const value = this.expandableReasoningStack.pop();
    if (value === undefined) {
      return this.pinOpenReasoning();
    }
    if (target === "in-place") {
      for (const id of value.entryIds ?? (value.entryId === undefined ? [] : [value.entryId])) {
        this.expandedReasoningIds.add(id);
      }
    }
    if (target === "in-place" && value.entryId !== undefined) {
      this.flushOutputBatchNow();
      this.refreshClassicProjection();
      this.schedulePresentationCommit();
    } else {
      const id = `${value.entryId ?? "reasoning"}:expanded:${String(this.reasoningReplays.length)}`;
      const replay = this.reasoningReplay(
        id,
        value.entryIds ?? (value.entryId === undefined ? [] : [value.entryId]),
      );
      if (replay !== undefined) {
        this.reasoningReplays = [...this.reasoningReplays, replay];
      }
      this.expandedReasoningIds.add(id);
      this.refreshClassicProjection();
    }
    this.setExpandableReasoning(this.expandableReasoningStack.at(-1) ?? null);
    return true;
  };

  /** A turn's settled reasoning joined into one entry, for the classic scrollback to print again. */
  private reasoningReplay(id: string, sourceIds: readonly string[]): OutputEntryWithId | undefined {
    const sources = this.document.entries.filter(
      (entry) => sourceIds.includes(entry.id) && entry.content.kind === "reasoning",
    );
    const first = sources[0];
    if (first?.content.kind !== "reasoning") {
      return undefined;
    }
    return {
      id,
      type: "streamContent",
      message: {
        ...first.content,
        text: sources
          .map((entry) => (entry.content.kind === "reasoning" ? entry.content.text : ""))
          .join("\n\n"),
      },
      timestamp: new Date(first.timestamp),
    };
  }

  appendStream = (kind: StreamKind, delta: string): void => {
    if (delta.length === 0) {
      return;
    }
    this.flushOutputBatchNow();
    const last = lastDocumentEntry(this.document);
    const matching =
      last?.id === this.document.streamingId &&
      (kind === "response" ? last?.content.kind === "agent" : last?.content.kind === "reasoning");
    if (!matching) {
      this.streamPacer.flush();
      this.streamReveal = null;
    }
    this.applyStreamDelta(kind, delta);
    this.streamPacer.receive();
  };

  /**
   * Pace streamed text for someone reading it as it arrives. Turned on by the
   * renderer that is mounted, and left off for a screen reader, where text
   * that keeps growing is announced over and over.
   */
  setStreamPacing = (enabled: boolean): void => {
    this.streamPacingEnabled = enabled;
    this.streamPacer.setPaced(this.streamPacingEnabled && this.readerFollowing);
  };

  /**
   * Whether the reader can see the live edge. While they can't (scrolled up,
   * or an overlay covers the transcript) there is nobody to pace for, so the
   * answer is shown whole and what they come back to is complete.
   */
  setReaderFollowing = (following: boolean): void => {
    this.readerFollowing = following;
    this.streamPacer.setPaced(this.streamPacingEnabled && this.readerFollowing);
  };

  private applyStreamDelta(kind: StreamKind, delta: string): void {
    const next = appendDocumentStream(
      this.document,
      kind,
      delta,
      `output-${this.sourceNamespace}-${++this.pendingOutputIdCounter}`,
      new Date().toISOString(),
    );
    if (next.streamingId !== undefined && this.streamReveal?.id !== next.streamingId) {
      this.streamReveal = { id: next.streamingId, length: 0 };
    }
    this.publishDocument(next);
  }

  finalizeStream = (): void => {
    this.flushOutputBatchNow();
    this.streamPacer.end();
    this.streamReveal = null;
    this.publishDocument(settleDocumentStream(this.document));
  };

  clearOutputs = (): void => {
    this.streamPacer.reset();
    this.resetDocumentControls();
    this.outputBatch = [];
    this.batchFlushScheduled = false;
    this.documentGeneration += 1;
    this.publishDocument(
      createDocument(`session:${String(this.documentGeneration)}`, this.document.revision + 1, []),
    );
  };

  private resetDocumentControls(): void {
    this.turnThought = NO_THOUGHT;
    this.reasoningReplays = [];
    this.classicProjection = undefined;
    this.streamReveal = null;
    this.expandedReasoningIds.clear();
    this.expandedReceiptIds.clear();
    this.pinnedReasoningIds.clear();
    this.liveReasoningIds.clear();
    this.deferredReasoningIds.clear();
    this.turnThoughtIds = [];
    this.expandableReasoningStack.length = 0;
    this.ephemeralRegions.clear();
    this.subagentCancels.clear();
    this.publishEphemeralRegions();
    this.subagentRuns.clear();
    this.delistedSubagentRunIds.clear();
    this.publishSubagentRuns();
    this.setExpandableReasoning(null);
  }

  /** Publish a data-only menu. Pass the continuation here, not on the snapshot. */
  setActiveMenu = (menu: ActiveMenu | null, onComplete?: (result: PromptResult) => void): void => {
    this.promptContinuation = menu === null ? null : (onComplete ?? null);
    patchSlice(this.session, { activeMenu: menu });
  };

  /**
   * Replace the published menu's data while keeping its continuation, for a surface that fills
   * in after it was first shown. A no-op when nothing is published, so a late refresh cannot
   * resurrect a menu that was already answered.
   */
  refreshActiveMenu = (menu: ActiveMenu): void => {
    if (this.session.getSnapshot().activeMenu === null) {
      return;
    }
    patchSlice(this.session, { activeMenu: menu });
  };

  /**
   * Answer the published surface. Clears the snapshot, then invokes the
   * write-side continuation once. A second call is a no-op.
   */
  completePrompt = (result: PromptResult): void => {
    if (this.session.getSnapshot().activeMenu === null && this.promptContinuation === null) {
      return;
    }
    const continuation = this.promptContinuation;
    this.promptContinuation = null;
    patchSlice(this.session, { activeMenu: null });
    continuation?.(result);
  };

  /**
   * Start a command run that answers in the panel. The panel opens on its first output, so a
   * command that only shows a picker never flashes an empty one.
   */
  beginCommandPanel = (): number => {
    this.commandPanelSerial += 1;
    return this.commandPanelSerial;
  };

  /**
   * Add a run's output to its panel. A newer run's panel replaces an older one, and output
   * from a run whose panel was already closed is dropped rather than reopening it.
   */
  appendCommandPanel = (id: number, command: string, entry: CommandPanelEntry): void => {
    if (id <= this.closedCommandPanel) {
      return;
    }
    const current = this.session.getSnapshot().commandPanel;
    if (current !== null && current.id > id) {
      return;
    }
    const entries = current?.id === id ? [...current.entries, entry] : [entry];
    patchSlice(this.session, { commandPanel: { id, command, entries } });
  };

  closeCommandPanel = (): void => {
    const current = this.session.getSnapshot().commandPanel;
    if (current === null) {
      return;
    }
    this.closedCommandPanel = Math.max(this.closedCommandPanel, current.id);
    patchSlice(this.session, { commandPanel: null });
  };

  getCommandPanelSnapshot(): CommandPanel | null {
    return this.session.getSnapshot().commandPanel;
  }

  /** Registered by the chat for its lifetime; see `runCommandImmediately`. */
  registerImmediateCommandRunner = (runner: ((text: string) => boolean) | null): void => {
    this.immediateCommandRunner = runner;
  };

  /**
   * Run `text` now when it is a command that only reads, busy turn or not, instead of
   * queueing it or sending it as a turn. False when it is anything else, which the caller
   * then submits or queues as usual.
   */
  runCommandImmediately = (text: string): boolean =>
    this.immediateCommandRunner?.(text.trim()) ?? false;

  getActiveMenuSnapshot(): ActiveMenu | null {
    return this.session.getSnapshot().activeMenu;
  }

  setConnector = (name: string, status: ConnectorStatus): void => {
    const next = new Map(this.session.getSnapshot().connectors);
    next.set(name, status);
    patchSlice(this.session, { connectors: next });
  };

  getConnectorsSnapshot(): ReadonlyMap<string, ConnectorStatus> {
    return this.session.getSnapshot().connectors;
  }

  setApprovalRequest = (request: PendingApproval | null): void => {
    patchSlice(this.session, { approvalRequest: request });
  };

  setRetryNotice = (notice: RetryNotice | null): void => {
    if (notice === null && this.session.getSnapshot().retryNotice === null) {
      return;
    }
    patchSlice(this.session, { retryNotice: notice });
  };

  getRetryNoticeSnapshot(): RetryNotice | null {
    return this.session.getSnapshot().retryNotice;
  }

  getApprovalRequestSnapshot(): PendingApproval | null {
    return this.session.getSnapshot().approvalRequest;
  }

  requestRendererFallback = (): void => {
    this.rendererFallbackHandler?.();
  };

  registerRendererFallbackHandler = (handler: () => void): (() => void) => {
    this.rendererFallbackHandler = handler;
    return () => {
      if (this.rendererFallbackHandler === handler) {
        this.rendererFallbackHandler = null;
      }
    };
  };

  getActivitySnapshot(): ActivityState {
    return this.session.getSnapshot().activity;
  }

  getPromptSnapshot(): PromptState | null {
    return this.prompt.getSnapshot().prompt;
  }

  getCurrentConversationSnapshot(): CurrentConversation | null {
    return this.session.getSnapshot().currentConversation;
  }

  getWorkingDirectorySnapshot(): string | null {
    return this.session.getSnapshot().workingDirectory;
  }

  getRunStatsSnapshot(): RunStats {
    return this.session.getSnapshot().runStats;
  }

  getEphemeralRegionsSnapshot(): readonly EphemeralRegion[] {
    return this.ephemeral.getSnapshot().regions;
  }

  getExpandableReasoningSnapshot(): ExpandableReasoning | null {
    return this.ephemeral.getSnapshot().expandableReasoning;
  }

  getMessageQueueSnapshot(): readonly QueueEntry[] {
    return this.prompt.getSnapshot().messageQueue;
  }

  getChatBusySnapshot(): boolean {
    return this.session.getSnapshot().chatBusy;
  }
}

export const store = new UIStore();

export function useOutputSlice(): OutputSnapshot {
  return useSyncExternalStore(
    store.subscribeOutput,
    store.getOutputSnapshot,
    store.getOutputSnapshot,
  );
}

export function useSessionSlice(): SessionSnapshot {
  return useSyncExternalStore(
    store.subscribeSession,
    store.getSessionSnapshot,
    store.getSessionSnapshot,
  );
}

export function usePromptSlice(): PromptSnapshot {
  return useSyncExternalStore(store.subscribePrompt, store.getPromptSlice, store.getPromptSlice);
}

export function useSubagentsSlice(): SubagentsSnapshot {
  return useSyncExternalStore(
    store.subscribeSubagents,
    store.getSubagentsSnapshot,
    store.getSubagentsSnapshot,
  );
}

export function useEphemeralSlice(): EphemeralSnapshot {
  return useSyncExternalStore(
    store.subscribeEphemeral,
    store.getEphemeralSnapshot,
    store.getEphemeralSnapshot,
  );
}

/** One committed snapshot for every fullscreen region. Prompt continuations remain separate. */
export function usePresentationSlice(): PresentationSnapshot {
  return useSyncExternalStore(
    store.subscribePresentation,
    store.getPresentationSnapshot,
    store.getPresentationSnapshot,
  );
}
