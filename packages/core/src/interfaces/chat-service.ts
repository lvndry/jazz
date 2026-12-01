/**
 * `ChatService` interface for running an interactive chat session loop
 * between a user and an agent.
 */
import { Context, Effect, type FileSystem } from "effect";
import type { SkillService } from "@/core/skills/skill-service";
import type { ChatApprovalMode } from "@/core/types/config";
import type { Agent } from "@/core/types/index";
import type { ChatMessage } from "@/core/types/message";
import type { WorkflowService } from "@/core/workflows/workflow-service";
import type { AgentConfigService } from "./agent-config";
import type { AgentService } from "./agent-service";
import type { FileSystemContextService } from "./fs";
import type { JazzStateService } from "./jazz-state";
import type { LLMService } from "./llm";
import type { LoggerService } from "./logger";
import type { PersonaService } from "./persona-service";
import type { PresentationService } from "./presentation";
import type { TerminalService } from "./terminal";
import type { ToolRegistry, ToolRequirements } from "./tool-registry";

/** How a chat session ended, so the command can pick its exit code. */
export interface ChatSessionEnd {
  /**
   * `exit` when the user left (`/exit`, a command that ends the chat, or a
   * failure). `end-of-input` when a non-interactive terminal ran out of stdin.
   */
  readonly reason: "exit" | "end-of-input";
  /** Messages and commands the session received from the user. */
  readonly messagesReceived: number;
}

/**
 * Chat service interface for managing chat sessions with AI agents
 *
 * Provides methods for starting and managing interactive chat sessions with agents.
 * Handles session initialization, message logging, and conversation flow.
 */
export interface ChatService {
  /**
   * Start an interactive chat loop with an AI agent
   *
   * Creates a new chat session, initializes logging, and runs an interactive loop
   * where users can chat with the agent. The session persists until the user exits.
   *
   * @param agent - The agent to chat with
   * @param options - Optional configuration for the chat session
   * @returns An Effect that resolves with how the session ended
   */
  readonly startChatSession: (
    agent: Agent,
    options?: {
      stream?: boolean;
      /** Reopen this persisted conversation instead of creating a new identity. */
      conversationId?: string;
      initialHistory?: ChatMessage[];
      /** The approval mode the resumed conversation was last in; absent, `chat.defaultApprovalMode` applies. */
      initialApprovalMode?: ChatApprovalMode;
      /** Sent as the session's first turn, as if typed at the first prompt. */
      initialMessage?: string;
      maxIterations?: number;
      /**
       * Skip persistence for this session entirely: no conversation history
       * save (on /new or exit), no per-message session log, and the
       * `manage_memory` tool is withheld. File tools and telemetry are separate
       * and retain their normal behavior. Mirrors `jazz run --ephemeral`.
       */
      ephemeral?: boolean;
    },
  ) => Effect.Effect<
    ChatSessionEnd,
    never,
    | TerminalService
    | LoggerService
    | FileSystemContextService
    | FileSystem.FileSystem
    | AgentConfigService
    | JazzStateService
    | ToolRegistry
    | AgentService
    | LLMService
    | PresentationService
    | ToolRequirements
    | SkillService
    | WorkflowService
    | PersonaService
  >;
}

export const ChatServiceTag = Context.Service<ChatService>("ChatService");
