/**
 * Contracts shared by run initialization, the execution loop and its callers. Runner options
 * describe the caller's authority and live callbacks; the run context holds the resolved
 * tools, model gates and services that batch and streaming execution use for that turn.
 */
import type { Effect, FileSystem } from "effect";
import type { DurationExtension } from "@/core/agent/run/duration-extension";
import type { BrowserSessions } from "@/core/agent/tools/browser/session";
import type { ComputerSessions } from "@/core/agent/tools/computer/session";
import type { ProviderName } from "@/core/constants/models";
import type { TelemetryTraceParent } from "@/core/interfaces/telemetry";
import type { UserSecretStore } from "@/core/secrets/user-secrets";
import type { RunOrigin } from "@/core/spend/sources";
import type { GeneratedArtifact } from "@/core/types/artifact";
import type { AttachmentKind, MessageAttachment } from "@/core/types/attachment";
import type { FinishReason } from "@/core/types/chat";
import type {
  ChatMessage,
  ConversationMessages,
  MemorySource,
  RecalledMemory,
} from "@/core/types/message";
import type { DisplayConfig } from "@/core/types/output";
import type { WorkspaceContextInput } from "@/core/types/plugin";
import type { RemoteCaller } from "@/core/types/remote-door";
import type {
  EgressTaint,
  ResolvedUserSecret,
  StoppedToolCall,
  ToolProgressEvent,
} from "@/core/types/tools";
import type {
  ApprovalOutcome,
  AutoApprovePolicy,
  ToolCall,
  ToolDefinition,
  ToolExecutionContext,
} from "@/core/types/tools";
import type { RunDeadline } from "@/core/utils/run-deadline";
import type { UserZoneSource } from "@/core/utils/user-time-zone";
import type { Agent } from "../types";
import type { UserInputAttachmentResolution } from "./agent-prompt";
import type { ReduceToolResultsFn } from "./context/advised-tool-clearing";
import type { MemoryOpportunityRecorder } from "./memory-opportunity-recorder";
import type { createAgentRunMetrics, RunCost, RunSpendReport } from "./metrics/agent-run-metrics";
import type { CacheMissReason } from "./metrics/prompt-cache";
import type { CancelCause } from "./run/cancel-cause";
import type { Blackboard } from "./subagents/blackboard";
import type { SubagentSupervisor } from "./subagents/supervisor";

/**
 * Configuration options for running an agent conversation.
 *
 * This interface defines all the parameters needed to execute a single turn of an agent conversation,
 * including the agent configuration, user input, conversation context, and execution settings.
 *
 */
/**
 * What a run takes from the chat it runs in: the live approval mode, the approvals remembered
 * this session and how new ones are remembered, messages typed while it works, and the stream
 * setting. A chat builds these once, fresh per run, for its own turns and for a goal's cycles run
 * in front of the user, so a cycle behaves like any other turn of that chat.
 */
export type ChatTurnOptions = Pick<
  AgentRunnerOptions,
  | "stream"
  | "autoApprovePolicy"
  | "autoApprovedCommands"
  | "autoApprovedTools"
  | "onAutoApproveCommand"
  | "onAutoApproveTool"
  | "checkQueuedMessage"
  | "awaitQueuedMessage"
  | "onDetachedToolComplete"
  | "offersShellEscape"
  | "hostIsUserDevice"
>;

/** A message delivered into a run while it works, at the start of its next step. */
export interface QueuedMessage {
  /** What the model reads, framing included. */
  readonly content: string;
  /**
   * What the person typed, when the message carries their own words. It becomes a memory
   * source the model may quote, exactly as the run's first message is. Only this text is
   * scanned for attachment paths; `content` may also contain untrusted background output.
   */
  readonly typed?: string;
}

/** A durable controller that starts runs on its own: a loop or a goal. */
export type RunStarter = "loop" | "goal";

/** A Ctrl+B-detached tool call that has since finished. */
export interface DetachedToolResult {
  /** The tool name the model called, as it appears in the conversation. */
  readonly toolName: string;
  /** One-line outcome with the result body, framed as untrusted when the tool marked it so. */
  readonly summary: string;
}

/** When a checkpoint is taken: before a state-changing tool batch, or at an iteration boundary. */
export type CheckpointPhase = "pre-execution" | "iteration";

export interface AgentRunnerOptions {
  /**
   * The agent to execute.
   */
  readonly agent: Agent;
  /**
   * The user's input or query for this conversation turn.
   * This is the primary instruction that the agent will process and respond to.
   */
  readonly userInput: string;
  /** Lets the model quote `userInput` as the basis for memory writes, deletes and renames. */
  readonly trustUserInputAsMemorySource?: boolean;
  /** Replaces the sources derived from history and `userInput`, as the memory extractor does. */
  readonly memorySources?: readonly MemorySource[];
  /**
   * Attachments placed directly on this run's first user message.
   *
   * For paths a caller has already resolved and validated — model-companion
   * delegation being the reason this exists. They ride outside path-scanning
   * (`resolveUserInputAttachments`), which stays reserved for text the user typed;
   * kinds the target model cannot ingest are dropped with an explanatory note,
   * same as scanned ones.
   */
  readonly initialAttachments?: readonly MessageAttachment[];
  /**
   * Media kinds the caller vouches this model reads, replacing what the model catalog says.
   *
   * Set by a named companion's `accepts`: a model served under a local id is absent from the
   * catalog, which would otherwise read it as text-only and drop every attachment.
   */
  readonly declaredAttachmentKinds?: readonly AttachmentKind[];
  /**
   * Replaces the system prompt the persona would build, verbatim; an empty string sends none.
   *
   * Set for a named companion with a fixed `prompt`: a single-task model such as PaddleOCR-VL
   * answers garbage once Jazz's full persona prompt precedes its input.
   */
  readonly systemPromptOverride?: string;
  /**
   * Scan `userInput` for local media paths and attach the files they name. On unless set to
   * `false`. A remote door sets `false`, because its caller's text naming a path on this machine
   * must never upload that file to a provider.
   */
  readonly ingestUserInputPaths?: boolean;
  /**
   * Who started this run through a remote door, when it was not the operator.
   *
   * A run with a remote caller gets no operator context (standing preferences, AGENTS.md) and
   * never attaches files from paths in its input. The run record keeps the caller, so a resumed
   * run keeps that boundary.
   */
  readonly remoteCaller?: RemoteCaller;
  /**
   * Which conversation this turn belongs to.
   *
   * Generated when absent. The same id across turns is what gives a caller continuity, and
   * it is also what groups the run's logs and its todos — there used to be a second field
   * for that, bound once per terminal sitting, which is how starting a new conversation
   * ended up inheriting the previous one's todo list.
   */
  readonly conversationId?: string;
  /** Parent trace context inherited by an internal child run. */
  readonly telemetryParent?: TelemetryTraceParent;
  /**
   * If true, this is an internal sub-agent run (e.g., summarization).
   * UI elements like thinking indicators will be suppressed.
   */
  readonly internal?: boolean;
  /**
   * If set, the streaming renderer routes its reasoning + response deltas
   * into the named ephemeral live region instead of the global scrollback
   * pending buffer. Used by sub-agents so their output stays bounded inside
   * the parent's live panel and never interleaves with the parent's response.
   */
  readonly ephemeralRegionId?: string;
  /**
   * Maximum number of iterations (agent reasoning loops) allowed for this run.
   * Each iteration may involve tool calls and LLM responses.
   * If not specified, falls back to `maxIterations` in app config and then to
   * `DEFAULT_MAX_ITERATIONS`.
   */
  readonly maxIterations?: number;
  /**
   * Maximum iterations for sub-agent runs started by this run. If not specified, falls back
   * to `maxSubagentIterations` in app config, then unlimited in a terminal conversation or
   * `DEFAULT_MAX_SUBAGENT_ITERATIONS` when unattended.
   */
  readonly maxSubagentIterations?: number;
  /**
   * Per-run spend ceiling in USD (own tokens plus any sub-agent spend). Checked between
   * iterations, not preemptively mid-call — a run can overshoot by at most one iteration's
   * cost before stopping. Skipped entirely when cost is unknown (e.g. an unpriced local
   * model), so it never guess-aborts a run it cannot verify the spend of.
   * If not specified, falls back to `maxCostUSD` in app config; unset at both means uncapped.
   */
  readonly maxCostUSD?: number;
  /**
   * Per-run token ceiling (own prompt + completion tokens; sub-agent token spend is not
   * rolled up, unlike cost). Checked between iterations, same soft-checkpoint timing as
   * `maxCostUSD`. Needs no pricing metadata, so it still enforces on an unpriced/local model
   * where a cost cap cannot fire.
   * If not specified, falls back to `maxTokens` in app config; unset at both means uncapped.
   */
  readonly maxTokens?: number;
  /**
   * Per-run ceiling on the tokens the run writes: completion tokens only, reasoning included,
   * with prompts left out. A parent sets it on a sub-agent it spawns. Checked between
   * iterations like `maxTokens`; there is no app-config fallback, so unset means uncapped.
   */
  readonly maxOutputTokens?: number;
  /**
   * Wall-clock spend budget in ms. The agent gets ephemeral pressure nudges at 50/80/90% of
   * its work time, which is 85% of the budget; once that is spent the run is stopped wherever
   * it is, a model call or tool included, and writes its answer in the remaining 15%.
   * If not specified, falls back to `maxDurationMs` in app config; unset at both means uncapped.
   */
  readonly maxDurationMs?: number;
  /** Time granted to the run after it started, added to `maxDurationMs` wherever the loop reads it. */
  readonly durationExtension?: DurationExtension;
  /**
   * A wall-clock deadline enforced outside the run (`jazz run --timeout`), which kills the
   * process when it passes. The run treats it as a time budget that can move: it stops working
   * while part of the deadline is still left and spends that part writing its answer. An
   * extension (a human approval wait) pushes the stop out with it.
   */
  readonly deadline?: Pick<RunDeadline, "remainingMs" | "budgetMs">;
  /**
   * Called once when the run ends, however it ends (answer, failure, interruption), with what
   * it spent. The one place a caller learns the cost of a run that produced no response.
   */
  readonly onRunSpend?: (spend: RunSpendReport) => void;
  /**
   * Called for each sub-agent whose spend arrives after `onRunSpend`, because it kept working
   * once the run ended. The spend ledger records it either way.
   */
  readonly onLateChildSpend?: (spend: RunCost) => void;
  /**
   * Full conversation history to date, including prior assistant, user, and tool messages.
   * Use this to preserve context across turns (e.g., approval flows, multi-step tasks).
   */
  readonly conversationHistory?: ChatMessage[];
  /**
   * Override streaming behavior (from --stream or --no-stream CLI flags).
   * - `true`: Force streaming on - responses are rendered in real-time as they're generated
   * - `false`: Force streaming off - wait for complete response before rendering
   * - `undefined`: Use auto-detection based on environment and configuration (default)
   */
  readonly stream?: boolean;
  /**
   * Auto-approve policy for tool execution in workflows.
   * When set, tools matching the policy will be auto-approved without user interaction.
   * - `true` or `"high-risk"`: Auto-approve all tools
   * - `"low-risk"`: Auto-approve read-only and low-risk tools
   * - `"read-only"`: Auto-approve only read-only tools
   * - `undefined`: Safe mode — auto-approve read-only and low-risk *where a
   *   human can be prompted*; approve nothing on an unattended surface
   *
   * Can also be a getter function for real-time policy updates (e.g., Shift+Tab toggle).
   */
  readonly autoApprovePolicy?: AutoApprovePolicy | (() => AutoApprovePolicy | undefined);
  /**
   * Shell commands to auto-approve for execute_command tool (prefix match).
   */
  readonly autoApprovedCommands?: readonly string[];
  /**
   * Callback invoked when the user chooses "always approve" for a specific command
   * from the approval prompt. Returns an Effect for async persistence.
   */
  readonly onAutoApproveCommand?: (command: string) => Effect.Effect<void>;
  /**
   * Tool names to auto-approve for this session (e.g. "edit_file", "write_file").
   * When a tool name appears in this list, it will be auto-approved without prompting.
   */
  readonly autoApprovedTools?: readonly string[];
  /**
   * Whether a person on this surface is shown the goals the agent proposes and can accept them.
   * Only then does the run get `propose_goal`; anywhere else a proposal would sit unseen while
   * the rest of the run lost its tools.
   */
  readonly offersGoalProposals?: boolean;
  /**
   * Whether the person on this surface can run a shell command themselves with `! <command>`.
   * Only the interactive terminal chat sets it; tools read it from their context.
   */
  readonly offersShellEscape?: boolean;
  /**
   * What started this run when it is not a person: a loop's runs get `end_loop`, a goal's
   * cycles get `report_goal_cycle`, and no other run gets either.
   */
  readonly startedBy?: RunStarter;
  /**
   * Which entry point started this run, for the spend ledger, the spend caps and the
   * notify targets. Unset reads as `{ source: "run" }`: unattended, so a reached cap
   * refuses it. Ignored for internal runs, whose cost is part of their parent's.
   */
  readonly origin?: RunOrigin;
  /**
   * Hard ceiling on this run's toolset, intersected after personas and built-in
   * categories resolve. Sub-agents inherit their parent's tools this way.
   */
  readonly toolAllowlist?: readonly string[];
  /**
   * Withhold the tools that solicit an answer from a human (`ask_user_question`,
   * `ask_file_picker`, `ask_user_secret`), so the model is never offered a way to block on somebody
   * who isn't there.
   *
   * Interactive surfaces leave this off. A headless run sets it unless its caller
   * can relay a question and write the answer back: a CI or cron run that stops to
   * ask something hangs until its timeout for nobody.
   */
  readonly withholdInteractiveTools?: boolean;
  /**
   * Park instead of declining when a gated tool needs an approval this process cannot
   * obtain. Requires a durable `RunStore` in the layer, since the record is what a later
   * process resumes from. Off by default, and never set for sub-agent runs.
   */
  readonly parkWhenUnattended?: boolean;
  /**
   * Told once when a tool batch is stopped part-way, however it is stopped (Esc, a deadline,
   * `--timeout`, SIGTERM), with what became of each call. A caller whose run is interrupted
   * gets no response, so this is where it learns what ran.
   */
  readonly onToolBatchStopped?: (calls: readonly StoppedToolCall[]) => void;
  /** Told what the run is doing while it does it. See `ToolExecutionContext.onToolEvent`. */
  readonly onToolEvent?: (event: ToolProgressEvent) => void;
  /**
   * Approvals already answered, keyed by `toolCallId`. Set when resuming a parked run.
   */
  readonly resolvedApprovals?: ReadonlyMap<string, ApprovalOutcome>;
  /** Answers supplied when resuming an ask_user_question parked in another process. */
  readonly resolvedUserInputs?: ReadonlyMap<
    string,
    { readonly kind: "answered"; readonly response: string } | { readonly kind: "declined" }
  >;
  /** Selections supplied when resuming an ask_file_picker parked in another process. */
  readonly resolvedFilePickers?: ReadonlyMap<
    string,
    { readonly kind: "selected"; readonly path: string } | { readonly kind: "cancelled" }
  >;
  /** Secrets typed when resuming an ask_user_secret parked in another process; memory only. */
  readonly resolvedUserSecrets?: ReadonlyMap<string, ResolvedUserSecret>;
  /**
   * The typed-secret store of the run this one belongs to, for a sub-agent: it redacts and
   * substitutes the parent's typed secrets, and the parent closes it. A top-level run opens its
   * own and closes it when it ends.
   */
  readonly userSecrets?: UserSecretStore;
  /**
   * The browser holder of the run this one belongs to, for a sub-agent: it drives the parent's
   * browser, and the parent closes it. A top-level run opens its own and closes it when it ends.
   */
  readonly browserSessions?: BrowserSessions;
  /**
   * The computer-session holder the runner opened for this run. A sub-agent is never given the
   * computer tools, so it never shares its parent's.
   */
  readonly computerSessions?: ComputerSessions;
  /**
   * This run is continuing a parked one. Its history already ends mid-turn, so no user
   * message is appended.
   */
  readonly isResume?: boolean;
  /**
   * Continue recording under an existing run id instead of the fresh one the metrics
   * mint. Set when resuming, so the parked record is the one that finishes.
   */
  readonly runId?: string;
  /**
   * Tool calls left unanswered by a parked turn, executed before the loop's first LLM
   * call. Paired with `resolvedApprovals`, which carries the answer they were waiting on.
   */
  readonly pendingToolCalls?: readonly ToolCall[];
  /** How many sub-agent levels sit above this run. 0 at the top level. */
  readonly subagentDepth?: number;
  /** This run is a sub-agent, or one nested in a sub-agent, that outlives its parent's turn. */
  readonly outlivesTurn?: boolean;
  /**
   * The parent run's taint, handed to a sub-agent so both share one verdict on whether
   * external untrusted content has entered the run. Unset starts a fresh one from history.
   */
  readonly egressTaint?: EgressTaint;
  /**
   * Callback invoked when the user chooses "always approve" for a specific tool
   * from the approval prompt.
   */
  readonly onAutoApproveTool?: (toolName: string) => void;
  /**
   * Optional callback polled at the start of an iteration, before its LLM call,
   * to inject a queued user message into the running conversation.
   * When it returns a message with non-empty content, that content is appended as a
   * user message so the agent can incorporate mid-run guidance immediately.
   * `spawn_subagent` sets it on the child to deliver messages the user addressed to
   * that sub-agent; other internal runs (compaction, extraction) leave it unset.
   */
  readonly checkQueuedMessage?: () => QueuedMessage | undefined;
  /**
   * Completes once a message `checkQueuedMessage` would deliver is waiting. A tool that would
   * hold the run for long (`wait_subagents`) returns early on it, so the message is read now.
   */
  readonly awaitQueuedMessage?: () => Effect.Effect<void>;
  /**
   * The host's sub-agent supervisor, made with `outlivesRuns` by a host that gives the agent
   * another turn when a sub-agent finishes (a chat). Unset, the run gets a supervisor of its
   * own, and its sub-agents end with it.
   */
  readonly subagents?: SubagentSupervisor;
  /**
   * The board shared with the run's parent and siblings: a sub-agent gets its parent's, and a
   * chat passes one board for the whole conversation. Unset, the run starts an empty one.
   */
  readonly blackboard?: Blackboard;
  /**
   * Awaited at the start of each iteration, before `checkQueuedMessage` and the LLM call.
   * `spawn_subagent` sets it on a child so the parent can pause it there; a paused child makes
   * no model call until this returns.
   */
  readonly beforeStep?: () => Effect.Effect<void>;
  /**
   * Checked with the run's own caps between iterations: true stops the run as cost-capped.
   * `spawn_subagent` sets it on a child to the parent's pool, so children running at once share
   * one cost cap instead of each spending the parent's whole remainder.
   */
  readonly sharedCostExhausted?: () => boolean;
  /** Told the run's cost so far after each iteration, so a parent can count a child's live spend. */
  readonly onIterationSpend?: (costUSD: number | undefined) => void;
  /**
   * Called once when a tool call the user detached with Ctrl+B (see `getBackgroundSignal`
   * on `CompletionStrategy`) finishes running. The chat delivers it through
   * `checkQueuedMessage` while a run is going, and starts a turn with it when the chat is
   * idle. Not called for internal (sub-agent) runs.
   */
  readonly onDetachedToolComplete?: (result: DetachedToolResult) => void;
  /**
   * Called with this turn's transcript when the run fails, so the caller can keep the work
   * instead of reverting to the history it passed in. Dangling tool calls are closed. Not
   * called for internal (sub-agent) runs or a run that parks.
   */
  readonly onFailedTurn?: (messages: ConversationMessages) => void;
  /**
   * Called with this turn's transcript before the first model call and after every iteration
   * that continues, so the caller can save work a long turn has done before the turn ends.
   * Dangling tool calls are closed. Not called for internal (sub-agent) runs.
   *
   * A `"pre-execution"` checkpoint is also taken before a tool batch holding a call that may
   * change state; failing it stops that batch from starting. A failure at any other phase is
   * ignored.
   */
  readonly onCheckpoint?: (
    messages: ConversationMessages,
    phase: CheckpointPhase,
  ) => Effect.Effect<void, Error>;
  /**
   * IANA timezone (e.g. "Europe/Paris") for this run, copied into the tool
   * execution context so tools like add_reminder can resolve "now" in the
   * caller's local time without asking the model to supply a timezone string.
   * Unset means the user's zone is unknown unless `hostIsUserDevice` is set.
   */
  readonly timezone?: string;
  /** Where `timezone` came from; unset reads as the user's own configuration. */
  readonly timezoneSource?: UserZoneSource;
  /**
   * Whether this process runs on the user's own device, so the host zone is the user's zone.
   * Only the interactive terminal chat sets it.
   */
  readonly hostIsUserDevice?: boolean;
  /** The surface's command that remembers a zone for the conversation, such as `/tz`. */
  readonly zoneSettingCommand?: string;
  /**
   * Surface this run is replying on — copied into the system prompt so the model knows
   * whether it's in a terminal, a chat app, or posting a PR comment. Defaults to "cli".
   */
  /**
   * When true, withhold the `manage_memory` tool for this run so nothing gets
   * written to the agent's long-term memory. Unrelated to `ephemeralRegionId`
   * above (that one is a streaming-UI concept) — this is the "no persistence"
   * flag behind `jazz run --ephemeral`.
   */
  readonly disablePersistence?: boolean;
  /**
   * True when `conversationHistory` was compacted since the agent last ran (the `/compact`
   * command), so the first request carries the post-compaction context report.
   */
  readonly historyCompacted?: boolean;
  /**
   * True when `userInput` carries a literal task contract (exact output format, step
   * ordering) rather than an ordinary conversational turn — e.g. a workflow's prompt.
   * The initial user message it becomes is tagged `kind: "task"` so compaction pins
   * it instead of summarizing it away, which an LLM-generated summary is not obliged
   * to preserve verbatim.
   */
  readonly pinInitialMessage?: boolean;
}

/**
 * Response returned from executing an agent conversation.
 *
 * Contains the agent's response content, conversation metadata, tool execution results,
 * and the full message history for this turn. Use this to:
 * - Display the agent's response to the user
 * - Pass conversation history to subsequent turns
 * - Inspect tool calls and results for debugging or auditing
 * - Track conversation state and context
 */
export interface AgentResponse {
  /**
   * The agent's text response content.
   * This is the final answer or message from the agent after processing the user input
   * and executing any necessary tools. May be empty if the agent only performed tool calls
   * without providing a text response.
   */
  readonly content: string;
  /**
   * Reasoning / chain-of-thought text emitted by the model, when the provider
   * exposes it as a separate channel. Populated when the response carried
   * `reasoning_content` (e.g. llama.cpp with `--jinja`). Useful for callers
   * that want to distinguish "the model thought" from "the model answered".
   */
  readonly reasoning?: string;
  /**
   * The conversation identifier for this run.
   * This will be the same as the `conversationId` provided in options, or a newly generated
   * ID if one wasn't provided. Use this to track and correlate related conversation turns.
   */
  readonly conversationId: string;
  /**
   * Optional array of tool calls made by the agent during this turn.
   * Present when the agent decided to use tools to accomplish the task.
   * Each tool call includes the tool name, arguments, and call ID.
   *
   */
  readonly toolCalls?: ToolCall[];
  /**
   * Optional map of tool execution results, keyed by tool name.
   * Present when tools were executed during this turn.
   * Contains the results returned by each tool, which may include data, errors, or status information.
   *
   */
  readonly toolResults?: Record<string, unknown>;
  /**
   * Files produced during this run, in the order they were made.
   *
   * A list rather than a map because `toolResults` is keyed by tool name and keeps only the last
   * call — fine for inspecting what a tool returned, lossy for artifacts, where calling
   * `create_pdf` twice must yield two files.
   */
  readonly artifacts?: readonly GeneratedArtifact[];
  /**
   * Tools were configured but none were sent, because Jazz does not know the
   * model supports tool calling. Every surface shows this loudly: the agent
   * cannot act, only talk.
   */
  readonly toolsDisabled?: boolean;
  /**
   * Why the model stopped producing the final answer. `length` means the answer
   * was cut off; `content-filter` means the provider withheld it.
   */
  readonly finishReason?: FinishReason;
  /**
   * True when the run used every allowed iteration (`maxIterations`) without a
   * final answer. `content` is then empty, so callers read this flag instead of
   * guessing from the missing text.
   */
  readonly iterationLimited?: boolean;
  /**
   * True when the final model call returned no visible text and reported zero
   * completion tokens: the provider answered, but with nothing.
   */
  readonly emptyCompletion?: boolean;
  /** Set when the run was stopped (Esc, Ctrl+C) before it finished. */
  readonly interrupted?: boolean;
  /** Why the run was stopped; set together with `interrupted`. */
  readonly cancelCause?: CancelCause;
  /**
   * The full message list used for this turn, including system, user, assistant, and tool messages.
   * Pass this back on the next turn to retain context across approvals and multi-step tasks.
   *
   * This array contains the complete conversation state, including:
   * - System messages (agent instructions)
   * - User messages (input)
   * - Assistant messages (agent responses)
   * - Tool messages (tool execution results)
   */
  readonly messages?: ChatMessage[] | undefined;
  /**
   * Token usage for this turn (prompt + completion).
   * Used by the chat session to accumulate session cost for /cost.
   */
  readonly usage?: {
    readonly promptTokens: number;
    readonly completionTokens: number;
    /** Model requests the run made itself. */
    readonly requests?: number;
    readonly cacheReadTokens?: number;
    /** Cache reads over input, 0..1, across the requests that reported cache fields. Absent when none did. */
    readonly cacheHitRate?: number;
    /** True when `cacheHitRate` covers only some requests because others reported no cache fields. */
    readonly cacheHitRatePartial?: true;
    /** Why the run's latest request's cacheable prefix changed; absent before any request. */
    readonly cacheMissReason?: CacheMissReason;
  };
  /** Total estimated cost for the full run in USD. Populated when model pricing is available. */
  readonly costUSD?: number;
  /**
   * True when some token spend in this run — the run's own turns or any
   * sub-agent's — lacked pricing metadata, so `costUSD` understates real
   * spend. Cost-capped callers must treat such runs as unpriced.
   */
  readonly costIncomplete?: boolean;
  /**
   * Failed model attempts this run retried, with what they wasted. The wasted dollars are
   * already part of `costUSD`; `lowerBound` means the true figure may be higher because some
   * attempt produced output without reporting usage. Absent when nothing was retried.
   */
  readonly retryWaste?: {
    readonly retries: number;
    readonly wastedUSD?: number;
    readonly lowerBound: boolean;
  };
  /**
   * True when the run was stopped early because cumulative spend reached the configured
   * `maxCostUSD` cap. The answer is whatever the run had produced at that point — a partial
   * result, same as hitting the iteration limit.
   */
  readonly costCapped?: boolean;
  /**
   * True when the run was stopped early because cumulative own tokens reached the
   * configured `maxTokens` ceiling. The answer is whatever the run had produced at that
   * point — a partial result, same as hitting the iteration limit or the cost cap.
   */
  readonly tokenCapped?: boolean;
  /**
   * True when the run was stopped early because elapsed wall-clock time reached the
   * configured `maxDurationMs` budget. The answer is whatever the run had produced at
   * that point — a partial result, same as hitting any other cap.
   */
  readonly durationCapped?: boolean;
  /**
   * True when the run was stopped because the agent kept repeating the same tool calls after
   * it had already been told once to change approach. The answer is whatever it had produced.
   */
  readonly stalled?: boolean;
  /**
   * Set when the run ended with a tool batch stopped part-way (Esc, the run's time budget):
   * each of its calls, and whether it completed, was interrupted while running, or never
   * started. The transcript's tool results say the same to the model.
   */
  readonly stoppedToolCalls?: readonly StoppedToolCall[];
}

/**
 * Default display configuration (applies to both modes)
 */
export const DEFAULT_DISPLAY_CONFIG: DisplayConfig = {
  showReasoning: true,
  showToolExecution: true,
  collapseReasoning: true,
  mode: "hybrid",
};

/**
 * Common initialization data for agent runs
 */
export interface AgentRunContext {
  readonly agent: Agent;
  readonly actualConversationId: string;
  readonly context: ToolExecutionContext;
  readonly tools: ToolDefinition[];
  readonly expandedToolNames: readonly string[];
  readonly messages: ConversationMessages;
  /** Records which memory entries each model request could have used; absent without memory. */
  readonly memoryOpportunities?: MemoryOpportunityRecorder;
  /** Adds a source to the ones `context.memorySources` lists, for a user message delivered mid-run. */
  readonly admitMemorySource?: (source: MemorySource) => void;
  /** Memory entries matching a message delivered mid-run; absent where the run gets no saved memory. */
  readonly recallMemories?: (
    text: string,
    conversation: readonly ChatMessage[],
  ) => Effect.Effect<readonly RecalledMemory[], never, FileSystem.FileSystem>;
  /**
   * Resolves media paths in typed follow-ups with the run's model gates and tracked cwd.
   * Absent for remote callers and runs that must not ingest user-input paths. Never pass
   * background output here: only `QueuedMessage.typed` is a user attachment request.
   */
  readonly resolveUserInputAttachments?: (
    userInput: string,
  ) => Effect.Effect<UserInputAttachmentResolution>;
  /**
   * Host-rendered, provider-only context for the first LLM request.
   * Never push this into `messages`: canonical history must remain byte-equivalent.
   */
  readonly initialProviderAdvisory?: string;
  /** Provider-only ambient workspace context, refreshed before every model request. */
  readonly workspaceContext?: (input: WorkspaceContextInput) => Effect.Effect<string | undefined>;
  /**
   * Decision-advised clear rung, injected when a `compact.tools` plugin is enabled. Absent otherwise,
   * leaving the deterministic clearer in charge.
   */
  readonly reduceToolResults?: ReduceToolResultsFn;
  /** Display name of the plugin providing `compact.tools`, to credit it in the run's UI. */
  readonly compactPluginName?: string;
  readonly runMetrics: ReturnType<typeof createAgentRunMetrics>;
  /** The supervisor the run's sub-agents are registered with; the runner attaches the run to it. */
  readonly subagents: SubagentSupervisor;
  readonly provider: ProviderName;
  readonly model: string;
  /**
   * Context window a local server reported for the loaded model at run start (llama.cpp's
   * `n_ctx`), when known. Feeds context accounting so a bare local server's real window is used
   * instead of a catalog guess; a pinned `numCtx` still takes precedence.
   */
  readonly serverContextWindow?: number;
  readonly connectedMCPServers: readonly string[];
  readonly maxRetries?: number;
  /** Iteration budget, already resolved from the call site, config, and default. */
  readonly maxIterations: number;
  /** Spend ceiling in USD, already resolved from the call site and config. Undefined = uncapped. */
  readonly maxCostUSD: number | undefined;
  /** Token ceiling, already resolved from the call site and config. Undefined = uncapped. */
  readonly maxTokens: number | undefined;
  /** Completion-token ceiling from the call site. Undefined = uncapped. */
  readonly maxOutputTokens: number | undefined;
  /** Wall-clock budget in ms, already resolved from the call site and config. Undefined = uncapped. */
  readonly maxDurationMs: number | undefined;
  /** The extension from `AgentRunnerOptions.durationExtension`. Undefined = none. */
  readonly durationExtension?: DurationExtension;
  /** The external deadline from `AgentRunnerOptions.deadline`. Undefined = none. */
  readonly deadline: Pick<RunDeadline, "remainingMs" | "budgetMs"> | undefined;
  readonly knownSkills: readonly {
    readonly name: string;
    readonly description: string;
    readonly path: string;
  }[];
}
