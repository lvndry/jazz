/**
 * Prepares a chat agent's config-dependent tools before the first prompt, so tool
 * discovery works immediately. Also connects its MCP servers, installs elicitation,
 * and publishes their prompts as slash commands without blocking chat on failures.
 */

import { registerMCPToolsForAgent } from "@jazz/core/agent/tools/register-mcp-tools";
import { registerPeerTools } from "@jazz/core/agent/tools/register-tools";
import { normalizeToolConfig } from "@jazz/core/agent/utils/tool-config";
import type { AgentConfigService } from "@jazz/core/interfaces/agent-config";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import type { MCPServerManager } from "@jazz/core/interfaces/mcp-server";
import { MCPServerManagerTag } from "@jazz/core/interfaces/mcp-server";
import {
  PresentationServiceTag,
  type PresentationService,
} from "@jazz/core/interfaces/presentation";
import type { TerminalService } from "@jazz/core/interfaces/terminal";
import type { ToolRegistry } from "@jazz/core/interfaces/tool-registry";
import type { Agent } from "@jazz/core/types";
import { conversationLogGroup } from "@jazz/core/utils/log-group";
import { Effect } from "effect";
import { errorTypeOf } from "@/cli/utils/error-type";
import { setMcpPromptCommands } from "@jazz/cli/chat/commands";
import { registerElicitationHandler } from "./elicitation";

/**
 * Set up the agent before its first message: register peer tools and connect MCP servers.
 *
 * This happens as part of "agent setup" phase before the chat loop starts.
 * MCP connections are established early so tools are available when needed.
 * If some MCP connections fail (e.g., invalid credentials), we show a warning
 * but continue the conversation - the agent can still use other available tools.
 */
export function setupAgent(
  agent: Agent,
  conversationId: string,
): Effect.Effect<
  void,
  never,
  | ToolRegistry
  | MCPServerManager
  | AgentConfigService
  | LoggerService
  | TerminalService
  | PresentationService
> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const presentation = yield* PresentationServiceTag;
    yield* logger.setLogGroup(conversationLogGroup(agent.id, conversationId));
    const setupStartedAt = Date.now();
    yield* registerPeerTools().pipe(
      Effect.catch((error) =>
        logger
          .warn("Peer tools could not be registered", { errorType: errorTypeOf(error) })
          .pipe(
            Effect.andThen(
              presentation.presentStatus(
                "Peer tools could not be registered. Try restarting Jazz.",
                "warning",
              ),
            ),
          ),
      ),
    );

    // Get agent's tool names
    const agentToolNames = normalizeToolConfig(agent.config.tools, {
      agentId: agent.id,
    });

    // Registered before connecting: a server may elicit during its very first
    // tool call, and there is no later hook that would still be in time.
    yield* registerElicitationHandler();

    // Register MCP tools for this agent (connects to relevant servers)
    // This happens before the first message as part of agent setup
    // Errors are handled gracefully - failed MCPs are logged but conversation continues
    const setupResult = yield* registerMCPToolsForAgent(agentToolNames).pipe(Effect.result);

    if (setupResult._tag === "Failure") {
      // MCP setup had errors, but we continue anyway
      yield* logger.warn("Some MCP connections failed during agent setup", {
        agentId: agent.id,
        conversationId,
        errorType: errorTypeOf(setupResult.failure),
        durationMs: Date.now() - setupStartedAt,
      });
      yield* presentation.presentStatus(
        "Some MCP servers could not be connected. The agent will continue with available tools.",
        "warning",
      );
      yield* presentation.presentStatus(
        "You can still chat with the agent, but tools from failed MCP servers won't be available.",
        "info",
      );
    } else {
      yield* logger.info("Agent setup completed", {
        agentId: agent.id,
        conversationId,
        connectedMcpServers: setupResult.success.length,
        durationMs: Date.now() - setupStartedAt,
      });
      yield* registerMcpPromptCommands(setupResult.success);
    }
  });
}

/**
 * Publish the connected servers' prompts as `/server:prompt` slash commands.
 *
 * MCP prompts are user-initiated, so a slash command is the right surface —
 * unlike tools, the model never invokes these. Servers that advertise no
 * prompts simply contribute nothing.
 */
function registerMcpPromptCommands(
  connectedServers: readonly string[],
): Effect.Effect<void, never, MCPServerManager | LoggerService> {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;

    if (connectedServers.length === 0) {
      setMcpPromptCommands([]);
      return;
    }

    const mcpManager = yield* MCPServerManagerTag;
    const commands: { name: string; description: string; usage?: string }[] = [];

    for (const serverName of connectedServers) {
      const prompts = yield* mcpManager.getServerPrompts(serverName).pipe(Effect.result);
      if (prompts._tag === "Failure") {
        yield* logger.debug("MCP prompt listing failed", {
          server: serverName,
          errorType: errorTypeOf(prompts.failure),
        });
        continue;
      }

      for (const prompt of prompts.success) {
        const declared = prompt.arguments ?? [];
        commands.push({
          name: `${serverName}:${prompt.name}`,
          description: prompt.description ?? prompt.title ?? `${serverName} prompt`,
          ...(declared.length > 0
            ? {
                usage: declared
                  .map((argument) =>
                    argument.required === true ? `<${argument.name}>` : `[${argument.name}]`,
                  )
                  .join(" "),
              }
            : {}),
        });
      }
    }

    setMcpPromptCommands(commands);

    if (commands.length > 0) {
      yield* logger.info("MCP prompt commands registered", { commandCount: commands.length });
    }
  });
}
