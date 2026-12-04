import { Cause, Effect, Layer, Option } from "effect";
import { recordMisfire } from "@/core/agent/tools/misfire-log";
import {
  logToolExecutionApproval,
  logToolExecutionError,
  logToolExecutionStart,
  logToolExecutionSuccess,
} from "@/core/agent/tools/tool-logging";
import type { AgentConfigService } from "@/core/interfaces/agent-config";
import type { LoggerService } from "@/core/interfaces/logger";
import {
  ToolRegistryTag,
  type Tool,
  type ToolRegistry,
  type ToolRequirements,
  type ToolSummary,
} from "@/core/interfaces/tool-registry";
import { redactToolResult } from "@/core/secrets/redaction";
import { redactionPlaceholder } from "@/core/secrets/secret-names";
import {
  planUserSecrets,
  substituteUserSecrets,
  unheldUserSecretNamesIn,
} from "@/core/secrets/user-secrets";
import { ToolNotFoundError } from "@/core/types/errors";
import type {
  ToolCategory,
  ToolDefinition,
  ToolExecutionContext,
  ToolExecutionResult,
} from "@/core/types/tools";
import { toError } from "@/core/utils/errors";
import { errorDiagnostics, logToolDiagnostic, toolLogFields } from "./tool-diagnostics";
import { toolKnownSecrets } from "./tool-secrets";
import {
  ASK_USER_SECRET_TOOL_NAME,
  LIST_SAVED_SECRETS_TOOL_NAME,
  USE_SAVED_SECRET_TOOL_NAME,
} from "./user-interaction";

/** Max length of a summary derived from a tool's `description` when no explicit `summary` is set. */
const SUMMARY_FALLBACK_MAX_LENGTH = 100;

/** Fallback for `ToolSummary.summary`; cuts at a word boundary so it doesn't end mid-word. */
function truncateForSummary(description: string): string {
  // Unicode line and paragraph separators break a line as surely as "\n" does in the prompt.
  const firstLine = description.split(/\r\n|[\n\r\u2028\u2029]/)[0]?.trim() ?? "";
  if (firstLine.length <= SUMMARY_FALLBACK_MAX_LENGTH) {
    return firstLine;
  }
  const cut = firstLine.slice(0, SUMMARY_FALLBACK_MAX_LENGTH);
  const lastSpace = cut.lastIndexOf(" ");
  return `${lastSpace > 0 ? cut.slice(0, lastSpace) : cut}...`;
}

/** What a call carrying this run's typed-secret placeholders may do. */
type UserSecretGate =
  | { readonly kind: "run"; readonly args: Record<string, unknown> }
  | {
      readonly kind: "refused";
      readonly reason: "secret_not_loaded" | "secret_in_unaccepted_argument";
      readonly placeholderCount: number;
      readonly error: string;
    };

/**
 * Put this run's typed secrets into `args` for a tool that accepts them, or refuse the call.
 *
 * An approval tool's proposing half keeps the placeholders, so the approval shows them and
 * the stored request never holds a value; its execute half, which runs once approved, gets the
 * values. A call with no typed-secret placeholder runs as written.
 */
function gateUserSecrets(
  tool: Tool<ToolRequirements>,
  args: Record<string, unknown>,
  context: ToolExecutionContext,
  acceptingTools: () => readonly string[],
): UserSecretGate {
  const store = context.userSecrets;
  if (store === undefined) {
    return { kind: "run", args };
  }
  const accepted = tool.userSecretArguments ?? [];
  const unheld = unheldUserSecretNamesIn(args, accepted, store);
  if (unheld.length > 0) {
    const placeholders = unheld.map(redactionPlaceholder).join(", ");
    return {
      kind: "refused",
      reason: "secret_not_loaded",
      placeholderCount: unheld.length,
      error:
        `${tool.name} was not run: ${placeholders} is not loaded in this run, so it would reach the tool as literal text. ` +
        `If it is saved (${LIST_SAVED_SECRETS_TOOL_NAME} shows what is), load it with ${USE_SAVED_SECRET_TOOL_NAME}; ` +
        `otherwise have the person type it with ${ASK_USER_SECRET_TOOL_NAME}. Then retry with the same placeholder.`,
    };
  }
  const plan = planUserSecrets(args, accepted, store);
  if (plan.kind === "none") {
    return { kind: "run", args };
  }
  if (plan.kind === "refuse") {
    const placeholders = plan.names.map(redactionPlaceholder).join(", ");
    const remedy = plan.toolAccepts
      ? `${tool.name} takes it only in ${accepted.join(", ")}.`
      : `Pass it to ${acceptingTools().join(", ")}.`;
    return {
      kind: "refused",
      reason: "secret_in_unaccepted_argument",
      placeholderCount: plan.names.length,
      error: `${tool.name} was not run: ${placeholders} stands for a secret the person typed. ${remedy}`,
    };
  }
  if (tool.approvalExecuteToolName !== undefined) {
    return { kind: "run", args };
  }
  return { kind: "run", args: substituteUserSecrets(args, accepted, store) };
}

/**
 * Tool registry for managing agent tools
 */

class DefaultToolRegistry implements ToolRegistry {
  private tools: Map<string, Tool<ToolRequirements>>;
  private toolCategories: Map<string, string>; // tool name -> category id
  private categories: Map<string, ToolCategory>; // category id -> ToolCategory object
  private aliasMap: Map<string, string>; // alias -> primary tool name
  private cachedDefinitions: readonly ToolDefinition[] | null = null;

  constructor() {
    this.tools = new Map<string, Tool<ToolRequirements>>();
    this.toolCategories = new Map<string, string>();
    this.categories = new Map<string, ToolCategory>();
    this.aliasMap = new Map<string, string>();
  }

  registerTool(tool: Tool<ToolRequirements>, category?: ToolCategory): Effect.Effect<void, never> {
    return Effect.sync(() => {
      this.tools.set(tool.name, tool);
      this.cachedDefinitions = null; // Invalidate cache on registration
      if (tool.aliases) {
        for (const alias of tool.aliases) {
          this.aliasMap.set(alias, tool.name);
        }
      }
      if (category) {
        this.toolCategories.set(tool.name, category.id);

        if (!this.categories.has(category.id)) {
          this.categories.set(category.id, category);
        }
      }
    });
  }

  unregisterTool(name: string): Effect.Effect<void, never> {
    return Effect.sync(() => {
      const tool = this.tools.get(name);
      if (!tool) {
        return;
      }

      this.tools.delete(name);
      this.toolCategories.delete(name);
      this.cachedDefinitions = null;

      if (tool.aliases) {
        for (const alias of tool.aliases) {
          if (this.aliasMap.get(alias) === name) {
            this.aliasMap.delete(alias);
          }
        }
      }
    });
  }

  registerForCategory(
    category: ToolCategory,
  ): (tool: Tool<ToolRequirements>) => Effect.Effect<void, never> {
    return (tool: Tool<ToolRequirements>) => this.registerTool(tool, category);
  }

  getTool(name: string): Effect.Effect<Tool<ToolRequirements>, ToolNotFoundError> {
    const resolvedName = this.aliasMap.get(name) ?? name;
    return Effect.sync(() => this.tools.get(resolvedName)).pipe(
      Effect.flatMap((tool) =>
        tool
          ? Effect.succeed(tool)
          : Effect.fail(
              new ToolNotFoundError({
                toolName: name,
                suggestion: `Check that the tool "${name}" is registered before use.`,
              }),
            ),
      ),
    );
  }

  /** Whether a tool is left out of listings: hidden, or in a category granted only by name. */
  private isUnlisted(tool: Tool<ToolRequirements>): boolean {
    const categoryId = this.toolCategories.get(tool.name);
    return (
      tool.hidden ||
      (categoryId !== undefined && this.categories.get(categoryId)?.internal === true)
    );
  }

  listTools(): Effect.Effect<readonly string[], never> {
    return Effect.sync(() => {
      const names: string[] = [];
      this.tools.forEach((tool) => {
        if (!this.isUnlisted(tool)) {
          names.push(tool.name);
        }
      });
      return names;
    });
  }

  /**
   * List all registered tool names, including hidden tools.
   * Used for validation to ensure hidden builtin tools can be referenced.
   */
  listAllTools(): Effect.Effect<readonly string[], never> {
    return Effect.sync(() => {
      const names = new Set<string>(this.tools.keys());
      for (const alias of this.aliasMap.keys()) {
        names.add(alias);
      }
      return Array.from(names);
    });
  }

  getToolDefinitions(): Effect.Effect<readonly ToolDefinition[], never> {
    return Effect.sync(() => {
      if (this.cachedDefinitions !== null) {
        return this.cachedDefinitions;
      }

      const definitions: ToolDefinition[] = [];

      this.tools.forEach((tool) => {
        // Filter out hidden tools - they should not be exposed to the LLM
        // Hidden tools (like execute_* approval tools) are only called by the system
        if (!tool.hidden) {
          const definition = {
            type: "function" as const,
            function: {
              name: tool.name,
              description: tool.description,
              parameters: tool.parameters,
              ...(tool.jsonSchema !== undefined ? { jsonSchema: tool.jsonSchema } : {}),
            },
          };
          definitions.push(definition);
          if (tool.aliases) {
            for (const alias of tool.aliases) {
              definitions.push({
                type: "function",
                function: {
                  ...definition.function,
                  name: alias,
                },
              });
            }
          }
        }
      });

      this.cachedDefinitions = definitions;
      return definitions;
    });
  }

  getToolDefinitionsFor(names: readonly string[]): Effect.Effect<readonly ToolDefinition[], never> {
    return Effect.sync(() => {
      const requested = new Set(names.map((name) => this.aliasMap.get(name) ?? name));
      const definitions: ToolDefinition[] = [];

      this.tools.forEach((tool) => {
        if (tool.hidden || !requested.has(tool.name)) {
          return;
        }
        definitions.push({
          type: "function",
          function: {
            name: tool.name,
            description: tool.description,
            parameters: tool.parameters,
            ...(tool.jsonSchema !== undefined ? { jsonSchema: tool.jsonSchema } : {}),
          },
        });
      });

      return definitions;
    });
  }

  getToolSummaries(names: readonly string[]): Effect.Effect<readonly ToolSummary[], never> {
    return Effect.sync(() => {
      const requested = new Set(names.map((name) => this.aliasMap.get(name) ?? name));
      const summaries: ToolSummary[] = [];

      this.tools.forEach((tool) => {
        if (tool.hidden || !requested.has(tool.name)) {
          return;
        }
        const categoryId = this.toolCategories.get(tool.name);
        const category = categoryId ? this.categories.get(categoryId) : undefined;
        summaries.push({
          name: tool.name,
          categoryId: category?.id ?? "other",
          categoryDisplayName: category?.displayName ?? "Other",
          summary: tool.summary ?? truncateForSummary(tool.description),
          description: tool.description,
        });
      });

      return summaries;
    });
  }

  partitionByTier(
    names: readonly string[],
  ): Effect.Effect<
    { readonly eager: readonly string[]; readonly deferred: readonly string[] },
    never
  > {
    return Effect.sync(() => {
      const eager: string[] = [];
      const deferred: string[] = [];

      for (const name of names) {
        const resolvedName = this.aliasMap.get(name) ?? name;
        const categoryId = this.toolCategories.get(resolvedName);
        const category = categoryId ? this.categories.get(categoryId) : undefined;
        if (category?.loadTier === "deferred") {
          deferred.push(name);
        } else {
          eager.push(name);
        }
      }

      return { eager, deferred };
    });
  }

  listToolsByCategory(): Effect.Effect<Record<string, readonly string[]>, never> {
    return Effect.sync(() => {
      const categories: Record<string, string[]> = {};

      this.tools.forEach((tool, toolName) => {
        if (!this.isUnlisted(tool)) {
          const categoryId = this.toolCategories.get(toolName);
          if (categoryId) {
            const category = this.categories.get(categoryId);
            // Use display name for UI, fallback to ID if category not foun
            const displayName = category?.displayName || categoryId;
            if (!categories[displayName]) {
              categories[displayName] = [];
            }
            categories[displayName].push(toolName);
          } else {
            // Default category for tools without category
            const defaultCategory = "Other";
            if (!categories[defaultCategory]) {
              categories[defaultCategory] = [];
            }
            categories[defaultCategory].push(toolName);
          }
        }
      });

      // Sort tool names within each category
      Object.keys(categories).forEach((category) => {
        const tools = categories[category];
        if (tools) {
          tools.sort();
        }
      });

      return categories;
    });
  }

  getToolsInCategory(categoryId: string): Effect.Effect<readonly string[], never> {
    return Effect.sync(() => {
      const tools: string[] = [];

      this.tools.forEach((tool, toolName) => {
        if (!tool.hidden && this.toolCategories.get(toolName) === categoryId) {
          tools.push(toolName);
        }
      });

      return tools.sort();
    });
  }

  listCategories(): Effect.Effect<readonly ToolCategory[], never> {
    return Effect.sync(() => {
      const categoryIds = new Set<string>();

      this.tools.forEach((tool, toolName) => {
        if (!this.isUnlisted(tool)) {
          const categoryId = this.toolCategories.get(toolName);
          if (categoryId) {
            categoryIds.add(categoryId);
          }
        }
      });

      const categories: ToolCategory[] = Array.from(categoryIds)
        .map((id) => this.categories.get(id))
        .filter((cat): cat is ToolCategory => cat !== undefined)
        .sort((left, right) => left.displayName.localeCompare(right.displayName));

      return categories;
    });
  }

  /** The visible tools a typed secret may reach, with the arguments that take it. */
  userSecretAcceptingToolNames(): readonly string[] {
    const names: string[] = [];
    this.tools.forEach((tool) => {
      const accepted = tool.userSecretArguments ?? [];
      if (accepted.length > 0 && !tool.hidden) {
        names.push(`${tool.name} (${accepted.join(", ")})`);
      }
    });
    return names.sort();
  }

  executeTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
  ): Effect.Effect<
    ToolExecutionResult,
    never,
    ToolRegistry | LoggerService | AgentConfigService | ToolRequirements
  > {
    // Capture this to avoid issues with Effect.gen not preserving context
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    const registry = this;
    return Effect.gen(function* () {
      const start = Date.now();
      // getTool errors should fail fast (tool not found is a critical error)
      const tool = yield* registry.getTool(name);

      yield* logToolExecutionStart(tool.name, args);

      const secretGate = gateUserSecrets(tool, args, context, () =>
        registry.userSecretAcceptingToolNames(),
      );
      if (secretGate.kind === "refused") {
        yield* logToolDiagnostic("info", "Tool call refused: typed secret placement", {
          toolName: tool.name,
          ...toolLogFields(context),
          reason: secretGate.reason,
          placeholderCount: secretGate.placeholderCount,
        });
      }
      const execution: Effect.Effect<ToolExecutionResult, Error, ToolRequirements> =
        secretGate.kind === "refused"
          ? Effect.succeed({ success: false, result: null, error: secretGate.error })
          : tool.execute(secretGate.args, context);
      // Execute tool and catch all errors (both Effect typed failures and defects/throws)
      // Use sandbox to promote defects into the error channel, then either to convert to values
      const eitherResult = yield* execution.pipe(Effect.sandbox, Effect.result);

      let unredacted: ToolExecutionResult;
      if (eitherResult._tag === "Failure") {
        const cause = eitherResult.failure;

        // Extract error message from the Cause: check typed failure first, then defects
        const failureOpt = Cause.findErrorOption(cause);
        let errorMessage = "Unknown error";
        let failureKind: "error" | "defect" | "interrupt" = "interrupt";
        let raised: unknown;
        if (Option.isSome(failureOpt)) {
          raised = failureOpt.value;
          failureKind = "error";
          errorMessage = toError(raised).message;
        } else {
          const firstDefect = cause.reasons.find(Cause.isDieReason);
          if (firstDefect !== undefined) {
            raised = firstDefect.defect;
            failureKind = "defect";
            errorMessage = toError(raised).message;
          }
        }
        yield* logToolDiagnostic("warn", "Tool execution raised instead of returning a result", {
          toolName: tool.name,
          ...toolLogFields(context),
          failureKind,
          ...errorDiagnostics(raised),
        });

        unredacted = {
          success: false,
          result: null,
          error: errorMessage,
        };
      } else {
        unredacted = eitherResult.success;
      }
      const knownSecrets = yield* toolKnownSecrets();
      const result = redactToolResult(unredacted, knownSecrets);

      const durationMs = Date.now() - start;

      if (result.success) {
        // Create a summary of the result for better logging
        const resultSummary = tool.createSummary?.(result);

        // Log successful execution with improved formatting
        yield* logToolExecutionSuccess(tool.name, durationMs, resultSummary, result.result);
      } else {
        // If this is an approval-required response, log as warning with special label
        const resultObj = result.result as
          { approvalRequired?: boolean; message?: string } | undefined;
        const isApproval = resultObj?.approvalRequired === true;
        if (isApproval) {
          const approvalMsg = resultObj?.message || result.error || "Approval required";
          yield* logToolExecutionApproval(tool.name, durationMs, approvalMsg);
        } else {
          const errorMessage = result.error || "Tool returned success=false";
          yield* logToolExecutionError(tool.name, durationMs, errorMessage);
          yield* recordMisfire(name, "runtime_error", errorMessage, durationMs, args);
        }
      }

      return result;
    }).pipe(
      Effect.catch((error: ToolNotFoundError | Error) => {
        return Effect.gen(function* () {
          const errorMessage = toError(error).message;
          yield* logToolExecutionError(undefined, 0, errorMessage);
          yield* recordMisfire(name, "tool_not_found", errorMessage, 0, args);
          return {
            success: false,
            result: null,
            error: errorMessage,
          };
        });
      }),
    );
  }
}

// Create a layer for providing the tool registry
export function createToolRegistryLayer(): Layer.Layer<ToolRegistry> {
  return Layer.succeed(ToolRegistryTag, new DefaultToolRegistry());
}

// Helper functions for common tool registry operations
export function registerTool(
  tool: Tool<ToolRequirements>,
): Effect.Effect<void, never, ToolRegistry> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    return yield* registry.registerTool(tool);
  });
}

/**
 * Create a category-scoped tool registration function
 *
 * Returns a function that registers tools under a specific category.
 * This provides a clean API for registering multiple tools in the same category
 * without having to pass the category to each registration call.
 *
 * @param category - The category object with id and displayName
 * @returns A function that registers tools under the specified category
 *
 */
export function registerForCategory(
  category: ToolCategory,
): Effect.Effect<
  (tool: Tool<ToolRequirements>) => Effect.Effect<void, never>,
  never,
  ToolRegistry
> {
  return Effect.gen(function* () {
    const registry = yield* ToolRegistryTag;
    return registry.registerForCategory(category);
  });
}
