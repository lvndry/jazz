/**
 * Assembles the system prompt and message list sent to the LLM for an agent turn:
 * persona instructions, environment facts, project instructions, tool guidance, and
 * the resolved user-input attachments for the current message.
 */

import { createHash } from "node:crypto";
import { Effect } from "effect";
import type { PersonaService } from "@/core/interfaces/persona-service";
import {
  formatPreferenceLine,
  formatSituationalPreferenceLine,
  PREFERENCES_HEADING,
  SITUATIONAL_PREFERENCES_HEADING,
  type ActivePreference,
} from "@/core/memory/preference-line";
import { formatTopicIndexLine, type SituationalRecallPlan } from "@/core/memory/recall";
import type { AttachmentKind, MessageAttachment } from "@/core/types/attachment";
import type {
  ChatMessage,
  ConversationMessages,
  MemorySource,
  RecalledMemory,
} from "@/core/types/message";
import { BoundedLruCache } from "@/core/utils/bounded-lru-cache";
import { systemInfo } from "@/core/utils/system-info";
import { renderMcpServerInstructions, type McpServerInstructions } from "./mcp-server-instructions";
import {
  MANAGE_MEMORY_TOOL_NAME,
  PROPOSE_LESSON_TOOL_NAME,
  VIEW_MEMORY_TOOL_NAME,
} from "./memory-recall-log";
import {
  renderProjectInstructions,
  type ProjectInstructionFile,
  type ProjectInstructionOmission,
} from "./project-instructions";
import {
  renderPromptLayersWithStablePrefix,
  type PromptSection,
  type RenderedPromptLayers,
} from "./prompts/layers";
import { ENVIRONMENT_TEMPLATE, renderHarnessPromptParts } from "./prompts/shared";
import { collectUserInputAttachments } from "./user-input-attachments";

/**
 * Attachments and user-facing notes for a user message, including a typed follow-up.
 *
 * Split out of `buildMessages` because the interesting part is the filtering: an attachment the
 * active model cannot read is dropped and *announced*, never silently omitted. A model promised
 * a screenshot and handed nothing will describe one it never saw.
 */
export function resolveUserInputAttachments(
  options: Pick<
    AgentPromptOptions,
    "userInput" | "workingDirectory" | "supportedAttachmentKinds" | "attachmentsAreLocal"
  >,
): Effect.Effect<UserInputAttachmentResolution, never> {
  if (options.workingDirectory === undefined) {
    return Effect.succeed({ attachments: [], notes: [] });
  }
  return Effect.tryPromise({
    try: () =>
      collectUserInputAttachments(
        options.userInput,
        options.workingDirectory as string,
        options.attachmentsAreLocal ?? false,
      ),
    catch: (error) => error,
  }).pipe(
    Effect.map((collected) => {
      const supported = options.supportedAttachmentKinds ?? [];
      const attachments: MessageAttachment[] = [];
      const notes: string[] = [...collected.warnings];

      for (const attachment of collected.attachments) {
        if (supported.includes(attachment.kind)) {
          attachments.push(attachment);
          continue;
        }
        notes.push(
          `[${attachment.path} is a ${attachment.kind} file and this model has no ${attachment.kind} input, so its contents were not sent. Say it could not be read rather than guessing at it.]`,
        );
      }
      return { attachments, notes };
    }),
    // Ingestion is best-effort: a probe or stat failure must not stop the turn.
    Effect.catch(() => Effect.succeed({ attachments: [], notes: [] })),
  );
}

/** Media accepted by the model and explanations for files it could not receive. */
export interface UserInputAttachmentResolution {
  readonly attachments: readonly MessageAttachment[];
  readonly notes: string[];
}

export interface AgentPersona {
  readonly name: string;
  readonly description: string;
  readonly systemPrompt: string;
  readonly userPromptTemplate: string;
  readonly tone?: string;
  readonly style?: string;
}

export interface AgentPromptOptions {
  /**
   * IANA zone the Environment date is shown in. Unset shows the host's zone, which is right
   * only where the host is the user's device.
   */
  readonly displayTimeZone?: string;
  readonly agentName: string;
  readonly agentDescription: string;
  readonly userInput: string;
  readonly memorySource?: MemorySource;
  /** Continuing a parked run: keep the transcript as-is and add no user message. */
  readonly isResume?: boolean;
  readonly conversationHistory?: ChatMessage[];
  readonly toolNames?: readonly string[];
  readonly availableTools?: Record<string, string>;
  /**
   * All skills available to the agent. Rendered as a compact index
   * (one line per skill) in the system prompt — the full `description` is shown
   * per skill, and the skill body is loaded JIT via `find_skills`.
   */
  readonly knownSkills?: readonly {
    readonly name: string;
    readonly description: string;
    readonly path: string;
  }[];
  /**
   * `deferred`-tier tools (see `ToolCategory.loadTier`) available to this run but not sent as
   * full schemas — rendered as a compact index so the model knows they exist and can fetch one
   * via `search_tools`, without paying every schema's token cost every turn.
   */
  readonly deferredTools?: readonly { readonly name: string; readonly summary: string }[];
  /**
   * Preferences in force for this run — every standing (`always/`) entry in the
   * agent's memory scopes — injected so the model acts on them without having
   * to remember to look them up.
   *
   * These are part of the prompt cache key, so amending a preference takes
   * effect on the next turn. They change only when a standing entry is written
   * or removed, which is an ordinary prompt change rather than a per-turn rewrite.
   */
  readonly activePreferences?: readonly ActivePreference[];
  /**
   * `when/<topic>/` entries: every one with the situation it applies to, or, for a store too
   * large to list, an index of its topics to search with `view_memory`.
   */
  readonly situationalMemory?: SituationalRecallPlan;
  /** Entries matched to `userInput`, attached to its message rather than the system prompt. */
  readonly recalledMemories?: readonly RecalledMemory[];
  /**
   * AGENTS.md files discovered for the working directory, outermost first.
   * Rendered verbatim into the system prompt so project conventions reach the
   * model without the user restating them every session.
   */
  readonly projectInstructions?: readonly ProjectInstructionFile[];
  readonly projectInstructionOmissions?: readonly ProjectInstructionOmission[];
  /**
   * `instructions` strings of the MCP servers this run is connected to. Server-controlled, so
   * they render inside the untrusted envelope, bounded and stripped of control characters. They
   * change only when the set of connected servers or a server's text changes.
   */
  readonly mcpServerInstructions?: readonly McpServerInstructions[];
  /**
   * Directory that relative attachment paths in `userInput` resolve against.
   *
   * When omitted, path-based attachment ingestion is skipped entirely rather than guessed at:
   * resolving against `process.cwd()` would silently attach the wrong file in any context that
   * runs an agent from somewhere other than the user's shell.
   */
  readonly workingDirectory?: string;
  /**
   * Attachment modalities the target model accepts. Attachments of other kinds are dropped with
   * an explanatory note rather than sent, since a provider rejects them outright.
   */
  readonly supportedAttachmentKinds?: readonly AttachmentKind[];
  /** Whether the target model runs locally, which relaxes attachment size limits. */
  readonly attachmentsAreLocal?: boolean;
  /**
   * Whether this model can produce media itself. When it cannot, the prompt gains a line telling
   * the agent how to point the user at an agent that can, instead of dead-ending on "I can't".
   */
  readonly canGenerateMedia?: boolean;
  /**
   * Surface this run is replying on. When set to a chat/CI surface (not "cli"), the prompt
   * gains a line telling the model it isn't in a terminal, so it doesn't suggest CLI-only
   * commands or frame a reply as if there were an interactive shell behind it.
   *
   * "cli" names a capability class, not a terminal emulator: Warp/Ghostty/iTerm/Terminal.app
   * all give the model the same thing (a human at a real shell who can run any command
   * suggested and reply interactively), so there is no guidance text that would ever differ
   * between them and no reason to enumerate them here. telegram/discord/github each get their
   * own value because the model's actual behavior must change per surface — whether it can
   * suggest a shell command, whether anyone will reply this turn, whether it's posting a
   * standalone comment. If the terminal itself ever needs to change what the model says,
   */
  /**
   * Attachments placed directly by the caller (model-companion delegation), merged onto
   * this run's first user message. Kinds the model cannot ingest are dropped with an
   * explanatory note; they are already resolved, so no path scanning touches them.
   */
  readonly initialAttachments?: readonly MessageAttachment[];
  /**
   * True when `userInput` carries a literal task contract (exact output format, step
   * ordering) rather than an ordinary conversational turn — e.g. a workflow's prompt.
   * The initial user message it becomes is tagged `kind: "task"` so compaction pins
   * it instead of summarizing it away, which an LLM-generated summary is not obliged
   * to preserve verbatim.
   */
  readonly pinInitialMessage?: boolean;
  /** Used verbatim instead of the persona-built system prompt; empty sends none on the wire. */
  readonly systemPromptOverride?: string;
}

/**
 * Pick the line shown in the system-prompt skill index.
 *
 * Mirrors `getSkillIndexLine` in skill-service but operates on the inline
 * `knownSkills` shape used by the prompt builder (no `source` required).
 * Returns the full `description`.
 */
function getSkillIndexLineFromOption(skill: {
  readonly name: string;
  readonly description: string;
}): string {
  const desc = skill.description.trim();
  if (desc.length === 0) {
    return skill.name;
  }
  return desc;
}

/**
 * Rendered system prompts kept per builder. A long-lived process alternates between a handful
 * of live variants (each agent's main prompt, its sub-agent personas, the summarizer); every
 * memory edit, tool-set change or new day mints a new key, and each prompt is tens of KB, so
 * stale variants must age out rather than accumulate for the life of a chat, daemon or bot.
 */
export const SYSTEM_PROMPT_CACHE_CAPACITY = 16;

export class AgentPromptBuilder {
  private systemPromptCache = new BoundedLruCache<string, RenderedPromptLayers>(
    SYSTEM_PROMPT_CACHE_CAPACITY,
  );

  /**
   * Get current system information including date and OS details.
   *
   * The facts themselves come from `systemInfo()` so the prompt and the
   * wizard's environment display can never drift apart.
   */
  private getSystemInfo(displayTimeZone?: string): Effect.Effect<
    {
      currentDate: string;
      osInfo: string;
      hardware: string;
      shell: string;
      hostname: string;
      username: string;
      homeDirectory: string;
      tty: string;
    },
    never
  > {
    return Effect.sync(() => {
      const { cwd: _cwd, ...facts } = systemInfo(displayTimeZone);
      return facts;
    });
  }

  /**
   * Compute a cache key for system prompt based on inputs that affect the output.
   * Includes the persona's system prompt content so edits to custom personas
   * are reflected immediately without waiting for a restart.
   * Includes date string to invalidate daily (since prompts include current date).
   */
  private computeSystemPromptCacheKey(
    personaName: string,
    options: AgentPromptOptions,
    personaSystemPrompt: string,
  ): string {
    const hash = createHash("md5");
    hash.update(personaName);
    hash.update(personaSystemPrompt);
    hash.update(options.agentName);
    hash.update(options.agentDescription);
    if (options.knownSkills && options.knownSkills.length > 0) {
      const skillFingerprints = options.knownSkills.map(
        (skill) => `${skill.name}|${skill.description}|${skill.path}`,
      );
      hash.update(JSON.stringify(skillFingerprints.sort()));
    }
    // The full tool set shapes the prompt: each harness rule that names a tool is rendered
    // only when that tool is offered, so a different tool set is a different prompt.
    if (options.toolNames && options.toolNames.length > 0) {
      hash.update(`tools:${[...options.toolNames].sort().join(",")}`);
    }
    if (options.deferredTools && options.deferredTools.length > 0) {
      const deferredFingerprints = options.deferredTools.map(
        (tool) => `${tool.name}|${tool.summary}`,
      );
      hash.update(`deferredTools:${JSON.stringify(deferredFingerprints.sort())}`);
    }
    // Content, not paths: amending a preference must take effect on the next
    // turn rather than serving a stale copy from the cache.
    if (options.activePreferences && options.activePreferences.length > 0) {
      hash.update(`activePreferences:${JSON.stringify(options.activePreferences)}`);
    }
    if (options.situationalMemory !== undefined) {
      hash.update(`situationalMemory:${JSON.stringify(options.situationalMemory)}`);
    }
    // Content, not just paths: editing an AGENTS.md must take effect on the
    // next turn rather than waiting for a process restart.
    if (options.projectInstructions && options.projectInstructions.length > 0) {
      for (const file of options.projectInstructions) {
        hash.update(`agentsmd:${file.path}:${file.truncatedBytes ?? 0}:${file.content}`);
      }
    }
    if (options.mcpServerInstructions && options.mcpServerInstructions.length > 0) {
      hash.update(`mcpServerInstructions:${JSON.stringify(options.mcpServerInstructions)}`);
    }
    for (const omission of options.projectInstructionOmissions ?? []) {
      hash.update(`agentsmd-omitted:${omission.path}:${omission.bytes}`);
    }
    hash.update(`canGenerateMedia:${options.canGenerateMedia ?? true}`);
    hash.update(`displayTimeZone:${options.displayTimeZone ?? "host"}`);
    // Invalidate daily since prompts include current date
    hash.update(
      new Date().toLocaleDateString("en-US", {
        ...(options.displayTimeZone !== undefined ? { timeZone: options.displayTimeZone } : {}),
      }),
    );
    return hash.digest("hex");
  }

  /**
   * Resolve a persona by name via PersonaService (built-in and custom).
   * Built-in personas ship in the package under personas/<name>/PERSONA.md;
   * custom personas live in ~/.jazz/personas/.
   *
   * There is no built-in fallback prompt. A persona that cannot be resolved is
   * a hard error, not a recoverable condition: for a built-in persona (e.g.
   * "default") it means the packaged personas/ directory is missing or
   * unreadable — a broken install — and for a custom persona it means the agent
   * references one that does not exist. Both must surface rather than be
   * silently masked by a generic prompt.
   */
  resolvePersona(
    name: string,
    personaService?: PersonaService,
  ): Effect.Effect<AgentPersona, Error> {
    return Effect.gen(
      function* (this: AgentPromptBuilder) {
        if (!personaService) {
          return yield* Effect.fail(
            new Error(
              `Cannot resolve persona "${name}": PersonaService is not available. ` +
                `The persona service layer must be provided to build a system prompt.`,
            ),
          );
        }

        const persona = yield* personaService.getPersonaByIdentifier(name);

        if (!persona.systemPrompt || persona.systemPrompt.trim().length === 0) {
          return yield* Effect.fail(
            new Error(
              `Persona "${name}" has an empty system prompt. Built-in personas ship ` +
                `with the package under personas/<name>/PERSONA.md.`,
            ),
          );
        }

        return {
          name: persona.name,
          description: persona.description,
          systemPrompt: persona.systemPrompt,
          userPromptTemplate: "{userInput}",
          ...(persona.tone !== undefined && { tone: persona.tone }),
          ...(persona.style !== undefined && { style: persona.style }),
        } satisfies AgentPersona;
      }.bind(this),
    );
  }

  /**
   * List available built-in persona names.
   * Does NOT include custom personas or the internal "summarizer".
   */
  listBuiltinPersonas(): Effect.Effect<readonly string[], never> {
    return Effect.succeed(["default", "coder", "researcher"]);
  }

  /**
   * Build a system prompt from a persona and options
   */
  buildSystemPrompt(
    personaName: string,
    options: AgentPromptOptions,
    personaService?: PersonaService,
  ): Effect.Effect<string, Error> {
    return this.buildSystemPromptParts(personaName, options, personaService).pipe(
      Effect.map((rendered) => rendered.text),
    );
  }

  /**
   * Build the system prompt and report how much of its start is identical on every turn of a
   * conversation. Persona text and harness rules are that span; the skills index, AGENTS.md,
   * preferences and the environment block (which carries the date) follow it. A persona that
   * places date or host placeholders itself changes daily, so its prompt has no stable span.
   */
  buildSystemPromptParts(
    personaName: string,
    options: AgentPromptOptions,
    personaService?: PersonaService,
  ): Effect.Effect<RenderedPromptLayers, Error> {
    return Effect.gen(
      function* (this: AgentPromptBuilder) {
        // Resolve persona first so its content is included in the cache key.
        // This ensures edits to custom personas invalidate the cache immediately.
        const persona = yield* this.resolvePersona(personaName, personaService);
        const cacheKey = this.computeSystemPromptCacheKey(
          personaName,
          options,
          persona.systemPrompt,
        );
        const cached = this.systemPromptCache.get(cacheKey);
        if (cached) {
          return cached;
        }
        const { currentDate, osInfo, hardware, shell, hostname, username, homeDirectory, tty } =
          yield* this.getSystemInfo(options.displayTimeZone);

        const fillEnvironment = (text: string): string =>
          text
            .replace("{currentDate}", currentDate)
            .replace("{osInfo}", osInfo)
            .replace("{hardware}", hardware)
            .replace("{shell}", shell)
            .replace("{homeDirectory}", homeDirectory)
            .replace("{hostname}", hostname)
            .replace("{username}", username)
            .replace("{tty}", tty);

        let personaPrompt = persona.systemPrompt
          .replace("{agentName}", options.agentName)
          .replace("{agentDescription}", options.agentDescription);
        let personaIsStable = true;

        const core: PromptSection[] = [];
        const scope: PromptSection[] = [];
        const live: PromptSection[] = [];

        if (personaName !== "summarizer") {
          const envBlock = fillEnvironment(ENVIRONMENT_TEMPLATE);
          const usesIndividualEnvironmentFields = [
            "{currentDate}",
            "{osInfo}",
            "{hardware}",
            "{shell}",
            "{homeDirectory}",
            "{hostname}",
            "{username}",
            "{tty}",
          ].some((placeholder) => personaPrompt.includes(placeholder));
          const filledPersonaPrompt = fillEnvironment(personaPrompt);
          personaIsStable =
            filledPersonaPrompt === personaPrompt && !personaPrompt.includes("{environment}");
          personaPrompt = filledPersonaPrompt;
          if (personaPrompt.includes("{environment}")) {
            personaPrompt = personaPrompt.replace("{environment}", envBlock);
          } else if (!usesIndividualEnvironmentFields) {
            live.push({ id: "environment", content: envBlock });
          }
        }

        core.push({
          id: "persona",
          content: personaPrompt,
          ...(personaIsStable ? { stable: true as const } : {}),
        });

        if (personaName !== "summarizer") {
          const skillsIndex = options.knownSkills
            ?.map((skill) => `- ${skill.name}: ${getSkillIndexLineFromOption(skill)}`)
            .join("\n");
          const deferredToolsIndex = options.deferredTools
            ?.map((tool) => `- ${tool.name}: ${tool.summary}`)
            .join("\n");
          const media =
            options.canGenerateMedia === false
              ? options.toolNames?.includes("generate_media") === true
                ? "delegated"
                : "unavailable"
              : undefined;

          const harness = renderHarnessPromptParts({
            hasTools: (options.toolNames?.length ?? 0) > 0,
            hasShell: options.toolNames?.includes("execute_command") === true,
            hasSubagents: options.toolNames?.includes("spawn_subagent") === true,
            hasToolResultRetrieval: options.toolNames?.includes("retrieve_tool_result") === true,
            hasMemoryRecall: options.toolNames?.includes(VIEW_MEMORY_TOOL_NAME) === true,
            hasMemoryWrite: options.toolNames?.includes(MANAGE_MEMORY_TOOL_NAME) === true,
            hasLessons: options.toolNames?.includes(PROPOSE_LESSON_TOOL_NAME) === true,
            ...(skillsIndex ? { skillsIndex } : {}),
            ...(deferredToolsIndex ? { deferredToolsIndex } : {}),
            ...(media ? { media } : {}),
          });
          core.push({
            id: "harness",
            content: harness.stable,
            ...(personaIsStable ? { stable: true as const } : {}),
          });
          if (harness.dynamic !== undefined) {
            core.push({ id: "harness-indexes", content: harness.dynamic });
          }

          if (
            (options.projectInstructions && options.projectInstructions.length > 0) ||
            (options.projectInstructionOmissions && options.projectInstructionOmissions.length > 0)
          ) {
            scope.push({
              id: "project-instructions",
              content: renderProjectInstructions(
                options.projectInstructions ?? [],
                undefined,
                options.projectInstructionOmissions,
              ),
            });
          }

          const mcpInstructions = renderMcpServerInstructions(options.mcpServerInstructions ?? []);
          if (mcpInstructions !== undefined) {
            scope.push({ id: "mcp-server-instructions", content: mcpInstructions });
          }

          if (options.activePreferences && options.activePreferences.length > 0) {
            live.push({
              id: "active-preferences",
              content: [
                PREFERENCES_HEADING,
                "How this user wants things done. Follow them without being asked. The bracketed tag is the memory scope each one came from.",
                ...options.activePreferences.map(formatPreferenceLine),
              ].join("\n"),
            });
          }

          const situationalMemory = options.situationalMemory;
          if (situationalMemory?.kind === "inline" && situationalMemory.entries.length > 0) {
            live.push({
              id: "situational-preferences",
              content: [
                SITUATIONAL_PREFERENCES_HEADING,
                "How this user wants things done in particular situations. The parentheses name the situation each one applies to; apply every one that matches the task, and several can apply at once. The first bracketed tag is the memory scope each one came from; the trailing brackets hold its path for manage_memory.",
                ...situationalMemory.entries.map(formatSituationalPreferenceLine),
              ].join("\n"),
            });
          }
          if (
            situationalMemory?.kind === "search" &&
            options.toolNames?.includes(VIEW_MEMORY_TOOL_NAME) === true
          ) {
            live.push({
              id: "memory-index",
              content: [
                "## Saved memory topics",
                "Situations you hold saved notes about this user for, by scope, with the number of notes when there are several. Notes whose words match a user message arrive with it. When your task touches a listed topic whose notes you have not seen, call view_memory with that topic as the query before acting on it.",
                ...situationalMemory.index.map(formatTopicIndexLine),
                ...(situationalMemory.omittedTopicCount > 0
                  ? [
                      `${situationalMemory.omittedTopicCount} smaller topics are not listed; view_memory with a query finds them too.`,
                    ]
                  : []),
              ].join("\n"),
            });
          }
        }

        const rendered = renderPromptLayersWithStablePrefix({ core, scope, live });

        // Cache the result
        this.systemPromptCache.set(cacheKey, rendered);
        return rendered;
      }.bind(this),
    );
  }

  /**
   * Build a user prompt from a persona and options
   */
  buildUserPrompt(
    personaName: string,
    options: AgentPromptOptions,
    personaService?: PersonaService,
  ): Effect.Effect<string, Error> {
    return Effect.gen(
      function* (this: AgentPromptBuilder) {
        const persona = yield* this.resolvePersona(personaName, personaService);
        return persona.userPromptTemplate.replace("{userInput}", options.userInput);
      }.bind(this),
    );
  }

  /**
   * Build complete messages for an agent, including system prompt and conversation history
   */
  buildAgentMessages(
    personaName: string,
    options: AgentPromptOptions,
    personaService?: PersonaService,
  ): Effect.Effect<ConversationMessages, Error> {
    return Effect.gen(
      function* (this: AgentPromptBuilder) {
        const renderedSystemPrompt =
          options.systemPromptOverride !== undefined
            ? { text: options.systemPromptOverride }
            : yield* this.buildSystemPromptParts(personaName, options, personaService);
        const userPrompt = yield* this.buildUserPrompt(personaName, options, personaService);

        const messages: ConversationMessages = [
          {
            role: "system",
            content: renderedSystemPrompt.text,
            ...(renderedSystemPrompt.stablePrefixLength !== undefined
              ? { stablePrefixLength: renderedSystemPrompt.stablePrefixLength }
              : {}),
          },
        ];

        // Add conversation history if available
        if (options.conversationHistory && options.conversationHistory.length > 0) {
          // Filter out system messages from history
          const filteredHistory = options.conversationHistory.filter(
            (msg) => msg.role !== "system",
          );

          messages.push(...filteredHistory);
        }

        // A resumed run continues a transcript that already ends mid-turn, on an assistant
        // message holding the tool call somebody just approved. There is no new user input
        // to add, and appending one would sit between that call and its result.
        if (options.isResume === true) {
          return messages;
        }

        // Add the current user input if not already in history.
        const lastHistoryMsg =
          options.conversationHistory?.[options.conversationHistory.length - 1];
        const effectiveUserContent =
          userPrompt && userPrompt.trim().length > 0 ? userPrompt : options.userInput;
        const alreadyInHistory =
          lastHistoryMsg?.role === "user" && lastHistoryMsg.content === effectiveUserContent;

        if (!alreadyInHistory && effectiveUserContent && effectiveUserContent.trim().length > 0) {
          // Media paths the user typed (or dropped into the terminal) become attachments on
          // this message, so the model receives the file itself rather than its name.
          const ingested = yield* resolveUserInputAttachments(options);

          // Caller-placed attachments (companion delegation) ride outside path scanning.
          // The same modality gate applies: a kind this model cannot ingest is dropped
          // with a note, because a provider would reject it outright.
          const callerAttachments: MessageAttachment[] = [];
          for (const attachment of options.initialAttachments ?? []) {
            if (
              options.supportedAttachmentKinds === undefined ||
              options.supportedAttachmentKinds.includes(attachment.kind)
            ) {
              callerAttachments.push(attachment);
              continue;
            }
            ingested.notes.push(
              `[${attachment.path} is a ${attachment.kind} file and this model has no ${attachment.kind} input, so its contents were not sent. Say it could not be read rather than guessing at it.]`,
            );
          }

          const attachments = [...ingested.attachments, ...callerAttachments];
          messages.push({
            role: "user",
            ...(options.memorySource !== undefined ? { memorySource: options.memorySource } : {}),
            content:
              ingested.notes.length > 0
                ? `${effectiveUserContent}\n\n${ingested.notes.join("\n")}`
                : effectiveUserContent,
            ...(attachments.length > 0 ? { attachments } : {}),
            ...(options.recalledMemories !== undefined && options.recalledMemories.length > 0
              ? { recalledMemories: options.recalledMemories }
              : {}),
            ...(options.pinInitialMessage === true ? { kind: "task" } : {}),
          });
        }

        return messages;
      }.bind(this),
    );
  }
}

export const agentPromptBuilder = new AgentPromptBuilder();
