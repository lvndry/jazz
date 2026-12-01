/**
 * Shared types for chat slash-command parsing, dispatch, and results.
 */

import type {
  ConversationRevision,
  ConversationUiEntry,
} from "@jazz/adapters/history/conversation-history-service";
import type { MemoryState } from "@jazz/core/memory/session-changes";
import type { Agent } from "@jazz/core/types";
import type { ChatApprovalMode } from "@jazz/core/types/config";
import type { ChatMessage } from "@jazz/core/types/message";
import type { AutoApprovePolicy } from "@jazz/core/types/tools";

/**
 * Types of special commands available in the chat interface
 */
export type CommandType =
  | "exit"
  | "model"
  | "memory"
  | "start"
  | "create"
  | "fork"
  | "detach"
  | "help"
  | "clear"
  | "tools"
  | "agents"
  | "peers"
  | "switch"
  | "compact"
  | "copy"
  | "reasoning"
  | "config"
  | "skills"
  | "plugins"
  | "context"
  | "work"
  | "cost"
  | "workflows"
  | "info"
  | "mcp"
  | "mode"
  | "resume"
  | "tree"
  | "rename"
  | "theme"
  | "export"
  | "retry"
  | "shell"
  | "limit"
  | "goal"
  | "loop"
  | "waits"
  | "subagents"
  | "learn"
  | "runSkill"
  | "runMcpPrompt"
  | "runPluginCommand"
  | "prose"
  | "unknown";

/**
 * The command types a built-in `CHAT_COMMANDS` entry can dispatch to. The rest
 * come from the shell escape, a registered skill, MCP prompt or plugin, or
 * input that is not a command.
 */
export type BuiltinCommandType = Exclude<
  CommandType,
  "shell" | "runSkill" | "runMcpPrompt" | "runPluginCommand" | "prose" | "unknown"
>;

/**
 * Parsed special command from user input
 */
export interface SpecialCommand {
  type: CommandType;
  args: string[];
}

/**
 * Result of executing a special command
 */
export interface CommandResult {
  /** Whether the chat loop should continue */
  shouldContinue: boolean;
  /** New conversation ID if conversation was reset/changed */
  newConversationId?: string;
  /** User-assigned title, kept for subsequent saves without a length limit. */
  newConversationTitle?: string;
  /** New conversation history if history was modified */
  newHistory?: ChatMessage[];
  /** `newHistory` is a compaction of the old one, so the next run is told its new context usage. */
  historyCompacted?: boolean;
  /** Saved on-screen transcript to repaint instead of one rebuilt from `newHistory`. */
  newUiTranscript?: readonly ConversationUiEntry[];
  /**
   * The revision the conversation's log is at after this command read or saved it: the
   * resumed conversation's for a switch, the current one's after a command saved it. A switch
   * without one starts from an empty log.
   */
  conversationRevision?: ConversationRevision;
  /**
   * Put the message back in the composer at the next prompt, so a mistyped
   * command can be fixed instead of retyped.
   */
  keepDraft?: boolean;
  /** Text to put in the composer at the next prompt (`/tree` editing an earlier message). */
  composerDraft?: string;
  /** Leave the on-screen chat as-is instead of redrawing it. */
  skipTranscriptRepaint?: boolean;
  /** New agent if agent was switched */
  newAgent?: Agent;
  /** The approval mode `/mode` switched this conversation to. */
  newApprovalMode?: ChatApprovalMode;
  /**
   * With `newConversationId`: the approval mode the conversation switched to was last in. Absent,
   * it opens in the configured default.
   */
  conversationApprovalMode?: ChatApprovalMode;
  /** Command prefix to add to auto-approved commands list */
  addAutoApprovedCommand?: string;
  /** Command prefix to remove from auto-approved commands list */
  removeAutoApprovedCommand?: string;
  /** Save current conversation history before resetting state */
  saveCurrentHistory?: boolean;
  /** Message to re-send to the agent immediately (set by /retry) */
  resendMessage?: string;
  /** Message to send to the agent after a user-side command has completed. */
  messageForAgent?: string;
  /** New session-wide limits set by /limit (a full replacement, not a patch — an absent field means "no limit"). */
  newSessionLimits?: SessionLimits;
  /** A goal the chat now works toward: its next turn starts right after the command. */
  attendGoal?: string;
}

/** Token usage accumulated for the current conversation (for /cost). */
export interface SessionUsage {
  requests: number;
  promptTokens: number;
  completionTokens: number;
  /** Failed model attempts retried this session. */
  retries?: number;
  /** What those attempts wasted; already counted in the run costs, not in the token totals above. */
  wastedUSD?: number;
  /** True when the real waste may be higher than `wastedUSD`. */
  wasteLowerBound?: boolean;
  /**
   * What Jazz's own side calls cost this session (naming the conversation), priced on the model
   * that answered them; not in the token totals above.
   */
  sideCostUSD?: number;
}

/**
 * Session-wide caps set by /limit. Checked against this conversation's
 * accumulated usage (the same numbers /cost and /info show) before every
 * turn; an absent field means that metric is uncapped.
 */
export interface SessionLimits {
  /** Max number of turns (user messages sent to the agent) for this conversation. */
  maxTurns?: number;
  /** Max cumulative estimated USD spend for this conversation. */
  maxCostUSD?: number;
  /** Max cumulative tokens (prompt + completion) for this conversation. */
  maxTokens?: number;
}

/**
 * Context needed to execute a command
 */
export interface CommandContext {
  agent: Agent;
  conversationId: string;
  /** Stored or explicitly assigned title for the current session. */
  conversationTitle?: string | undefined;
  /** The saved revision of this conversation the session builds on; passed to every save. */
  conversationRevision: ConversationRevision;
  /** Ephemeral conversations keep renamed titles in memory only. */
  ephemeral?: boolean;
  conversationHistory: ChatMessage[];
  /** A queued command may have later messages that must not be abandoned on handoff. */
  queuedAfterCommand?: boolean;
  /** Accumulated input/output tokens for this session (reset on /start). */
  sessionUsage: SessionUsage;
  /** Number of turns sent to the agent this conversation (reset on /start, for /limit). */
  sessionTurnCount: number;
  /** Session-wide turn/cost/token caps set by /limit (persists across /start). */
  sessionLimits: SessionLimits;
  /** Timestamp when the chat session started (for /info duration). */
  sessionStartedAt: Date;
  /** Memory as it stood when the chat session started (for /learn); absent when nothing persists. */
  memoryAtSessionStart?: MemoryState | undefined;
  /** Current auto-approve policy (for /mode display). */
  autoApprovePolicy?: AutoApprovePolicy;
  /** Currently auto-approved command prefixes (for /mode display). */
  autoApprovedCommands?: readonly string[];
  /** Commands persisted in config (always auto-approved across sessions). */
  persistedAutoApprovedCommands?: readonly string[];
  /** Currently auto-approved tool names for this session (for /mode display). */
  autoApprovedTools?: readonly string[];
  /** ID of the agent most recently chatted with, used to sort /agents and /switch. */
  lastUsedAgentId?: string | null;
}
