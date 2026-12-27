/**
 * Wires every builtin tool module into the tool registry under its category.
 * MCP and skill tools are registered elsewhere (per-server / per-agent), so
 * `registerAllTools` covers only what's globally available at startup.
 */

import { Effect, Layer } from "effect";
import { AgentConfigServiceTag, type AgentConfigService } from "@/core/interfaces/agent-config";
import type { ToolRegistry } from "@/core/interfaces/tool-registry";
import { ToolRegistryTag } from "@/core/interfaces/tool-registry";
import { createBlackboardTools } from "./blackboard";
import {
  createBrowserActTools,
  createBrowserAdoptTabTools,
  createBrowserBackTool,
  createBrowserCloseTool,
  createBrowserNavigateTool,
  createBrowserScreenshotTool,
  createBrowserSnapshotTool,
  createBrowserTabsTool,
} from "./browser/browser-tools";
import { createCompositionTool } from "./composition";
import {
  createComputerAcknowledgeDriverTool,
  createComputerAppsTool,
  createComputerEndTool,
  createComputerForegroundTools,
  createComputerGrantAppTool,
  createComputerInstallDriverTool,
  createComputerHandoffTools,
  createComputerInputTools,
  createComputerObserveTool,
  createComputerWaitTool,
  createComputerPointerTools,
} from "./computer/computer-tools";
import { computerUseReadiness } from "./computer/readiness";
import { createContextInfoTool, createGetTimeTool, createRetrieveToolResultTool } from "./context";
import { createPdfTool } from "./create-pdf";
import { fs } from "./fs";
import { createProposeGoalTool } from "./goal";
import { createReportGoalCycleTool } from "./goal-report";
import { createHttpRequestTool } from "./http";
import { createJobQueueTools } from "./job-queue";
import { createEndLoopTool } from "./loop";
import {
  createManageMemoryTool,
  createProposeLessonTool,
  createReviseMemoryTool,
  createSearchMemoryTool,
  createViewMemoryTool,
} from "./memory";
import { createWhoIsHereTool } from "./occupancy";
import { createAskPeerTool, createRequestClarificationTool } from "./peer";
import { createPerceptionTools } from "./perception";
import { createPublishCompositionTool } from "./publish-composition";
import {
  createAddReminderTool,
  createCancelReminderTool,
  createListRemindersTool,
} from "./reminder";
import { createSearchToolsTool } from "./search-tools";
import { createShellCommandTools } from "./shell";
import { createSkillTools } from "./skill";
import { createSubagentTools } from "./subagent";
import { createListTodosTool, createManageTodosTool } from "./todo";
import {
  BROWSER_CATEGORY,
  COMPUTER_CATEGORY,
  CONTEXT_CATEGORY,
  FILE_MANAGEMENT_CATEGORY,
  GOALS_CATEGORY,
  HTTP_CATEGORY,
  JOB_QUEUE_CATEGORY,
  MEMORY_CATEGORY,
  MEMORY_CURATION_CATEGORY,
  PEERS_CATEGORY,
  PERCEPTION_CATEGORY,
  REMINDER_CATEGORY,
  SEARCH_TOOLS_CATEGORY,
  SHELL_COMMANDS_CATEGORY,
  SKILLS_CATEGORY,
  SUBAGENT_CATEGORY,
  TODO_CATEGORY,
  USER_INTERACTION_CATEGORY,
  WAKE_TRIGGER_CATEGORY,
  COMPOSITION_CATEGORY,
  WEB_FETCH_CATEGORY,
  WEB_SEARCH_CATEGORY,
  WORKSPACE_CATEGORY,
} from "./tool-categories";
import { userInteractionTools } from "./user-interaction";
import { createWaitTools } from "./wait";
import {
  createCancelTriggerTool,
  createListTriggersTool,
  createRegisterTriggerTool,
} from "./wake-trigger";
import { createWebFetchTool } from "./web-fetch";
import { createWebSearchTool } from "./web-search";
import { createUpdateWorkStateTool } from "./work-state";
import { createManageWorkspaceTool, createViewWorkspaceTool } from "./workspace";

/**
 * Register every globally-available builtin tool.
 *
 * MCP tools are not registered here — they connect on first use via
 * `registerMCPToolsForAgent` so a hung server cannot stall CLI startup.
 * Skills are registered per-agent via `registerSkillSystemTools`.
 */
export function registerAllTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    yield* registerFileTools();
    yield* registerShellTools();
    yield* registerSearchTools();
    yield* registerHttpTools();
    yield* registerTodoTools();
    yield* registerMemoryTools();
    yield* registerWorkspaceTools();
    yield* registerReminderTools();
    yield* registerGoalTools();
    yield* registerWakeTriggerTools();
    yield* registerJobQueueTools();
    yield* registerContextTools();
    yield* registerSearchToolsTool();
    yield* registerSubagentTools();
    yield* registerPerceptionTools();
    yield* registerUserInteractionTools();
    yield* registerCompositionTools();
    yield* registerBrowserTools();
    yield* registerComputerTools();
  });
}

export function registerHttpTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(HTTP_CATEGORY);

    const httpRequestTool = createHttpRequestTool();

    yield* registerTool(httpRequestTool);
  });
}

export function registerFileTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(FILE_MANAGEMENT_CATEGORY);

    // Navigation tools
    yield* registerTool(fs.pwd());
    yield* registerTool(fs.ls());
    yield* registerTool(fs.cd());
    yield* registerTool(fs.stat());

    // Read tools
    yield* registerTool(fs.read());
    yield* registerTool(fs.readPdf());
    yield* registerTool(fs.pdfPageCount());

    // Search tools
    yield* registerTool(fs.grep());
    yield* registerTool(fs.find());

    // Write tools (approval required) - each returns { approval, execute }
    const writeTools = fs.write();
    yield* registerTool(writeTools.approval);
    yield* registerTool(writeTools.execute);

    const editTools = fs.edit();
    yield* registerTool(editTools.approval);
    yield* registerTool(editTools.execute);

    const mkdirTools = fs.mkdir();
    yield* registerTool(mkdirTools.approval);
    yield* registerTool(mkdirTools.execute);

    const rmTools = fs.rm();
    yield* registerTool(rmTools.approval);
    yield* registerTool(rmTools.execute);

    const mvTools = fs.mv();
    yield* registerTool(mvTools.approval);
    yield* registerTool(mvTools.execute);

    const cpTools = fs.cp();
    yield* registerTool(cpTools.approval);
    yield* registerTool(cpTools.execute);
  });
}

export function registerShellTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(SHELL_COMMANDS_CATEGORY);

    const shellTools = createShellCommandTools();
    yield* registerTool(shellTools.approval);
    yield* registerTool(shellTools.execute);

    const waitTools = createWaitTools();
    yield* registerTool(waitTools.approval);
    yield* registerTool(waitTools.execute);
    yield* registerTool(waitTools.cancelWaitFor);
  });
}

export function registerSearchTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerSearchTool = registry.registerForCategory(WEB_SEARCH_CATEGORY);
    const registerFetchTool = registry.registerForCategory(WEB_FETCH_CATEGORY);

    yield* registerSearchTool(createWebSearchTool());
    yield* registerFetchTool(createWebFetchTool());
  });
}

export function registerSkillSystemTools(
  skillNames: readonly string[],
): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(SKILLS_CATEGORY);

    for (const tool of createSkillTools(skillNames)) {
      yield* registerTool(tool);
    }
  });
}

export function registerTodoTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(TODO_CATEGORY);

    yield* registerTool(createManageTodosTool());
    yield* registerTool(createListTodosTool());
    yield* registerTool(createUpdateWorkStateTool());
  });
}

export function registerMemoryTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(MEMORY_CATEGORY);

    yield* registerTool(createViewMemoryTool());
    yield* registerTool(createSearchMemoryTool());
    yield* registerTool(createManageMemoryTool());
    yield* registerTool(createProposeLessonTool());
    yield* registry.registerForCategory(MEMORY_CURATION_CATEGORY)(createReviseMemoryTool());
  });
}

// NOTE (coordination, 2026-08-28): MemoryService.view/create/strReplace/insert/delete/rename
// just changed their first parameter from `agentId: string` to `scopes: readonly string[]`
// (memory is now partitioned into named scopes like "personal"/"github-project-a" rather than
// one silo per agent). WorkspaceService was structurally identical to the old MemoryService
// shape, which is why `Tool<WorkspaceToolDeps>` typechecked as `Tool<ToolRequirements>` below —
// that coincidence just broke. If this file fails to typecheck with an error naming
// WorkspaceService/MemoryService assignability, it's this change; see the memory-service PR/
// session on this same checkout for context before adjusting WorkspaceService.
export function registerWorkspaceTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(WORKSPACE_CATEGORY);
    yield* registerTool(createViewWorkspaceTool());
    yield* registerTool(createManageWorkspaceTool());
    yield* registerTool(createWhoIsHereTool());
  });
}

/**
 * Registers `ask_peer` and `request_clarification`, when any peer relationship exists at all.
 *
 * Config-dependent, so unlike the other groups this reads the config rather than being a
 * fixed list. An agent with no peers never sees either tool: a tool the model can see is a
 * tool it will try, and "you have no peers" is a worse answer than never offering.
 *
 * `ask_peer` further requires an *askable* peer (one with a `url`) — a peer added only so it
 * can ask *you* has no `url`, and offering a tool that can only ever fail is worse than not
 * offering it. `request_clarification` has no such extra condition: it never contacts anyone
 * itself, it only marks the current answer as withheld, so any configured peer relationship
 * at all — askable or not — is reason enough to offer it.
 */
export function registerPeerTools(): Effect.Effect<void, Error, ToolRegistry | AgentConfigService> {
  return Effect.gen(function* () {
    const configService = yield* AgentConfigServiceTag;
    const appConfig = yield* configService.appConfig;
    const peers = appConfig.peers ?? [];
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(PEERS_CATEGORY);

    const askPeerTool = createAskPeerTool(peers);
    if (askPeerTool !== undefined) {
      yield* registerTool(askPeerTool);
    }

    if (peers.length > 0) {
      yield* registerTool(createRequestClarificationTool());
    }
  });
}

export function registerGoalTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    yield* registry.registerForCategory(GOALS_CATEGORY)(createProposeGoalTool());
    yield* registry.registerForCategory(GOALS_CATEGORY)(createEndLoopTool());
    yield* registry.registerForCategory(GOALS_CATEGORY)(createReportGoalCycleTool());
  });
}

export function registerReminderTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(REMINDER_CATEGORY);

    yield* registerTool(createAddReminderTool());
    yield* registerTool(createListRemindersTool());
    yield* registerTool(createCancelReminderTool());
  });
}

export function registerWakeTriggerTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(WAKE_TRIGGER_CATEGORY);

    yield* registerTool(createRegisterTriggerTool());
    yield* registerTool(createListTriggersTool());
    yield* registerTool(createCancelTriggerTool());
  });
}

export function registerJobQueueTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(JOB_QUEUE_CATEGORY);

    const { enqueueBatch, listJobs, cancelBatch } = createJobQueueTools();
    yield* registerTool(enqueueBatch.approval);
    yield* registerTool(enqueueBatch.execute);
    yield* registerTool(listJobs);
    yield* registerTool(cancelBatch);
  });
}

export function registerContextTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(CONTEXT_CATEGORY);

    yield* registerTool(createContextInfoTool());
    yield* registerTool(createGetTimeTool());
    yield* registerTool(createRetrieveToolResultTool());
  });
}

export function registerSearchToolsTool(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(SEARCH_TOOLS_CATEGORY);

    yield* registerTool(createSearchToolsTool());
  });
}

export function registerCompositionTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(COMPOSITION_CATEGORY);

    yield* registerTool(createCompositionTool());
    // Same category: both turn HTML the agent wrote into a file, and both need Chromium.
    yield* registerTool(createPdfTool());
    // Same category: it delivers a composition over a URL the person can share.
    yield* registerTool(createPublishCompositionTool());
  });
}

export function registerBrowserTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(BROWSER_CATEGORY);

    yield* registerTool(createBrowserNavigateTool());
    yield* registerTool(createBrowserBackTool());
    yield* registerTool(createBrowserSnapshotTool());
    yield* registerTool(createBrowserScreenshotTool());
    yield* registerTool(createBrowserTabsTool());
    yield* registerTool(createBrowserCloseTool());
    const actTools = createBrowserActTools();
    yield* registerTool(actTools.approval);
    yield* registerTool(actTools.execute);
  });
}

/**
 * Registers `browser_adopt_tab`, the tool for sharing a tab from the person's own browser.
 *
 * It is always available: even a run that drives the local DevTools port by default can adopt
 * tabs the person opened. A run that launched its own headless Chrome simply has no user tabs
 * to offer, and the approval step says so.
 */
export function registerBrowserAdoptionTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(BROWSER_CATEGORY);
    const adoptTools = createBrowserAdoptTabTools();
    yield* registerTool(adoptTools.approval);
    yield* registerTool(adoptTools.execute);
  });
}

export function registerComputerTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerCategoryTool = registry.registerForCategory(COMPUTER_CATEGORY);
    const registerTool: typeof registerCategoryTool = (tool) =>
      registerCategoryTool({ ...tool, ready: computerUseReadiness });

    yield* registerTool(createComputerAppsTool());
    yield* registerTool(createComputerObserveTool());
    yield* registerTool(createComputerWaitTool());
    yield* registerTool(createComputerEndTool());
    for (const pair of [
      createComputerPointerTools(),
      createComputerInputTools(),
      createComputerForegroundTools(),
      createComputerHandoffTools(),
      createComputerGrantAppTool(),
      createComputerInstallDriverTool(),
      createComputerAcknowledgeDriverTool(),
    ]) {
      yield* registerTool(pair.approval);
      yield* registerTool(pair.execute);
    }
  });
}

export function registerSubagentTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(SUBAGENT_CATEGORY);

    for (const tool of [...createSubagentTools(), ...createBlackboardTools()]) {
      yield* registerTool(tool);
    }
  });
}

export function registerPerceptionTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(PERCEPTION_CATEGORY);

    for (const tool of createPerceptionTools()) {
      yield* registerTool(tool);
    }
  });
}

export function registerUserInteractionTools(): Effect.Effect<void, Error, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    const registerTool = registry.registerForCategory(USER_INTERACTION_CATEGORY);

    for (const tool of userInteractionTools) {
      yield* registerTool(tool);
    }
  });
}

/**
 * Layer that registers all globally-available builtin tools.
 *
 * Requires ToolRegistry. MCP and skills are registered per-agent, not here.
 */
export function createToolRegistrationLayer(): Layer.Layer<never, Error, ToolRegistry> {
  return Layer.effectDiscard(registerAllTools());
}
