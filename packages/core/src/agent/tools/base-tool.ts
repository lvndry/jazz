import { Effect } from "effect";
import { z } from "zod";
import type {
  Tool,
  ToolDisclosure,
  ToolReadiness,
  ToolReadinessContext,
  ToolReadinessRequirements,
  ToolRiskLevel,
} from "@/core/interfaces/tool-registry";
import type { ToolExecutionContext, ToolExecutionResult } from "@/core/types";
import type { WriteApprovalSnapshot } from "@/core/types/tools";
import { relaxToolArguments } from "./argument-tolerance";
import { logToolDiagnostic, selectedOperation, toolLogFields } from "./tool-diagnostics";

/**
 * Shared builders for Jazz tools.
 *
 * `defineTool` always validates arguments against the supplied Zod schema.
 * `defineApprovalTool` creates the visible proposal tool and the hidden
 * `execute_*` counterpart used after approval.
 */

export interface ToolValidatorResult<Args extends Record<string, unknown>> {
  readonly valid: boolean;
  readonly value?: Args;
  readonly errors?: readonly string[];
}

export type ToolValidator<Args extends Record<string, unknown>> = (
  args: Record<string, unknown>,
) => ToolValidatorResult<Args>;

export interface BaseToolConfig<R, Args extends Record<string, unknown>> {
  /**
   * name for the tool.
   */
  readonly name: string;
  /**
   * Human-readable description of what the tool does.
   */
  readonly description: string;
  /**
   * One-line summary for a `deferred`-tier tool, falling back to a truncated `description`.
   *
   * This is the only text `search_tools` matches, and matching is literal token overlap, so it
   * has to carry the words a request would use rather than the ones the implementation uses.
   */
  readonly summary?: string;
  /**
   * Optional array of tags for categorizing and organizing tools.
   */
  readonly tags?: readonly string[];
  /** Alternative names the LLM may use to call this tool. */
  readonly aliases?: readonly string[];
  /**
   * Tools granted together with this one, because it cannot be used without them:
   * `spawn_subagent` starts children that only `wait_subagents` collects. An agent granted this
   * tool gets these too, unless it denies them.
   */
  readonly companionTools?: readonly string[];
  /**
   * Zod schema defining the structure and validation rules for tool arguments.
   */
  readonly parameters: z.ZodTypeAny;
  /**
   * Original JSON Schema to advertise to the model when Zod conversion would be
   * lossy (MCP tools). When set, this is what the provider sees.
   */
  readonly jsonSchema?: Readonly<Record<string, unknown>>;
  /** If true, hide this tool from UI listings while keeping it callable. */
  readonly hidden?: boolean;
  /**
   * The level the approval policy judges a call against. Defaults to "read-only" for
   * regular tools, "high-risk" for approval tools. A regular tool above "read-only" is
   * gated by the executor: it asks, or is declined or parked when nobody can answer.
   */
  readonly riskLevel?: ToolRiskLevel;
  /** See `Tool.peerGrantRequired`. */
  readonly peerGrantRequired?: boolean;
  /** See `Tool.resolveRiskLevel`: the level of one call, when it depends on the arguments. */
  readonly resolveRiskLevel?: (args: Record<string, unknown>) => ToolRiskLevel;
  /** What an answer from this tool reveals about the operator. No default: decide. */
  readonly disclosure: ToolDisclosure;
  /**
   * Set when calling this tool sends model-authored content off this machine. Defaults to
   * `false`. Only the peer door reads it — see {@link Tool.egress}.
   */
  readonly egress?: boolean;
  /** See {@link Tool.userSecretArguments}. Defaults to none. */
  readonly userSecretArguments?: readonly string[];
  /**
   * Optional validator. When omitted, arguments are checked with
   * {@link makeZodValidator} against `parameters`.
   *
   * `parameters` is therefore an enforced gate, not just the schema shown to
   * the model: the handler receives the *parsed* value, so a plain `z.object`
   * drops any key it does not name. Tools whose schema is derived from an
   * external source (MCP, custom tools) should pass an explicit validator
   * rather than let a lossy conversion reject or empty valid calls.
   */
  readonly validate?: ToolValidator<Args>;
  /**
   * The main function that handles the tool execution logic.
   */
  readonly handler: (
    args: Args,
    context: ToolExecutionContext,
  ) => Effect.Effect<ToolExecutionResult, Error, R>;
  /**
   * Optional function to create a human-readable summary of the tool execution result.
   */
  readonly createSummary?: (result: ToolExecutionResult) => string | undefined;
  /**
   * Internal: Name of the execution tool to call after approval.
   * Set automatically by defineApprovalTool.
   */
  readonly approvalExecuteToolName?: string;
  /**
   * If true, this tool is expected to take a long time.
   * The UI will skip the "taking longer than expected" warning.
   */
  readonly longRunning?: boolean;
  /**
   * Custom timeout in milliseconds. Overrides the default 3-minute timeout.
   */
  readonly timeoutMs?: number;
  /** See {@link Tool.ready}. */
  readonly ready?: (
    context: ToolReadinessContext,
  ) => Effect.Effect<ToolReadiness, never, ToolReadinessRequirements>;
}

/**
 * Define a tool that validates arguments before calling `handler`.
 *
 * For approval-required tools, use `defineApprovalTool` instead.
 */
export function defineTool<R, Args extends Record<string, unknown>>(
  config: BaseToolConfig<R, Args>,
): Tool<R> {
  // Default risk level: "read-only" for regular tools, "high-risk" if it has approval
  const defaultRiskLevel: ToolRiskLevel = config.approvalExecuteToolName
    ? "high-risk"
    : "read-only";

  return {
    name: config.name,
    description: config.description,
    ...(config.summary !== undefined ? { summary: config.summary } : {}),
    tags: config.tags ?? [],
    ...(config.aliases ? { aliases: config.aliases } : {}),
    ...(config.companionTools ? { companionTools: config.companionTools } : {}),
    parameters: config.parameters,
    ...(config.jsonSchema !== undefined ? { jsonSchema: config.jsonSchema } : {}),
    hidden: config.hidden === true,
    riskLevel: config.riskLevel ?? defaultRiskLevel,
    ...(config.resolveRiskLevel !== undefined ? { resolveRiskLevel: config.resolveRiskLevel } : {}),
    disclosure: config.disclosure,
    egress: config.egress === true,
    ...(config.peerGrantRequired === true ? { peerGrantRequired: true } : {}),
    ...(config.userSecretArguments !== undefined
      ? { userSecretArguments: config.userSecretArguments }
      : {}),
    ...(config.approvalExecuteToolName
      ? { approvalExecuteToolName: config.approvalExecuteToolName }
      : {}),
    ...(config.longRunning ? { longRunning: true } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.ready !== undefined ? { ready: config.ready } : {}),
    createSummary: config.createSummary,
    execute(
      args: Record<string, unknown>,
      context: ToolExecutionContext,
    ): Effect.Effect<ToolExecutionResult, Error, R> {
      const validator = config.validate ?? makeZodValidator(config.parameters as z.ZodType<Args>);
      const relaxed =
        config.jsonSchema === undefined
          ? relaxToolArguments(config.name, config.parameters, args)
          : { args, relaxations: [] };
      const result = validator(relaxed.args);
      const ids = { toolName: config.name, ...toolLogFields(context) };
      if (!result.valid) {
        const errors = result.errors ?? ["Invalid arguments"];
        return logToolDiagnostic("info", "Tool arguments rejected", {
          ...ids,
          issueCount: errors.length,
        }).pipe(Effect.as({ success: false, result: null, error: errors.join("; ") }));
      }
      const parsedArgs = result.value as Args;
      const operation = selectedOperation(config.parameters, parsedArgs);
      return Effect.gen(function* () {
        for (const relaxation of relaxed.relaxations) {
          yield* logToolDiagnostic("debug", "tool argument relaxed", {
            ...ids,
            ...(relaxation.reason === "unknown_field" ? {} : { field: relaxation.field }),
            reason: relaxation.reason,
          });
        }
        if (Object.keys(operation).length > 0) {
          yield* logToolDiagnostic("info", "Tool call operation", { ...ids, operation });
        }
        return yield* config.handler(parsedArgs, context);
      });
    },
  };
}

/**
 * Build a runtime validator from a Zod schema. Keeps validation logic and typing in sync.
 */
export function makeZodValidator<Args extends Record<string, unknown>>(
  schema: z.ZodType<Args>,
): ToolValidator<Args> {
  return (args: Record<string, unknown>) => {
    const result = schema.safeParse(args);
    if (!result.success) {
      const errors = result.error.issues.map((issue) => {
        const path = issue.path.join(".");
        return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
      });
      return { valid: false, errors } as const;
    }
    return { valid: true, value: result.data } as const;
  };
}

/**
 * Format a tool description with the "EXECUTION TOOL" prefix.
 */
export function formatExecutionToolDescription(description: string): string {
  return `🔧 EXECUTION TOOL: ${description}`;
}

/**
 * Configuration for defining approval-required tools.
 * Creates both the approval tool (shown to LLM) and execution tool (hidden) from one definition.
 */
export interface ApprovalToolConfig<R, Args extends Record<string, unknown>> {
  /** Tool name (e.g., "write_file") - execution tool will be auto-named "execute_write_file" */
  readonly name: string;
  /** Description of what the tool does (will be prefixed with approval marker) */
  readonly description: string;
  /** One-line summary `search_tools` matches. See {@link BaseToolConfig.summary}. */
  readonly summary?: string;
  /** Optional tags for categorization */
  readonly tags?: readonly string[];
  /** Zod schema for parameters */
  readonly parameters: z.ZodTypeAny;
  /**
   * Risk level for auto-approval in workflows.
   * Defaults to "high-risk" for approval tools.
   */
  readonly riskLevel?: ToolRiskLevel;
  /** The level of one call, when it depends on the arguments. See `Tool.resolveRiskLevel`. */
  readonly resolveRiskLevel?: (args: Record<string, unknown>) => ToolRiskLevel;
  /** What an answer from this tool reveals about the operator. No default: decide. */
  readonly disclosure: ToolDisclosure;
  /**
   * Set when calling this tool sends model-authored content off this machine. Defaults to
   * `false`, and applies to both halves of the pair. See {@link Tool.egress}.
   */
  readonly egress?: boolean;
  /** See {@link Tool.userSecretArguments}. Applies to both halves of the pair. */
  readonly userSecretArguments?: readonly string[];
  /** Optional custom validator */
  readonly validate?: ToolValidator<Args>;
  /**
   * Generate the approval message shown to the user.
   *
   * Return types:
   * - `string` — simple approval message
   * - `{ message, previewDiff?, impact?, alwaysAsk?, rejectionMessage? }` — approval message with an
   *   optional diff preview, a one-line statement of the concrete effect (`214 files, 1.3 GB`),
   *   `alwaysAsk`, which puts the call to a person under every auto-approve policy and allowlist,
   *   and `rejectionMessage`, the message the model receives when the person declines
   * - `{ skipApproval: true, toolResult }` — bypass approval and return result directly to the LLM
   *   (use when pre-validation detects the edit will fail, e.g., pattern not found)
   */
  readonly approvalMessage: (
    args: Args,
    context: ToolExecutionContext,
  ) => Effect.Effect<
    | string
    | {
        message: string;
        writeSnapshot?: WriteApprovalSnapshot;
        previewDiff?: string;
        impact?: string;
        alwaysAsk?: true;
        rejectionMessage?: string;
      }
    | { skipApproval: true; toolResult: ToolExecutionResult },
    Error,
    R
  >;
  /** Custom error message when approval is required */
  readonly approvalErrorMessage?: string;
  /**
   * A string argument a person may rewrite on the approval card before accepting, such
   * as a shell command. The execution handler still validates the rewritten value.
   */
  readonly editableArg?: keyof Args & string;
  /** The actual execution handler (runs after approval) */
  readonly handler: (
    args: Args,
    context: ToolExecutionContext,
  ) => Effect.Effect<ToolExecutionResult, Error, R>;
  /** Optional summary generator */
  readonly createSummary?: (result: ToolExecutionResult) => string | undefined;
  /**
   * Custom timeout in milliseconds for the execution tool.
   * Overrides the default 3-minute executor timeout.
   */
  readonly timeoutMs?: number;
  /**
   * Suppresses the UI's "taking longer than expected" warning. Set it for a tool whose whole
   * purpose is to block for a long time, where that warning would be describing normal operation.
   */
  readonly longRunning?: boolean;
}

/**
 * Result of defineApprovalTool - contains both the approval and execution tools
 */
export interface ApprovalToolPair<R> {
  /** The approval tool (shown to LLM, returns approval-required) */
  readonly approval: Tool<R>;
  /** The execution tool (hidden, called by system after user approves) */
  readonly execute: Tool<R>;
  /** Convenience method to get both tools as an array for registration */
  readonly all: () => readonly [Tool<R>, Tool<R>];
}

/**
 * Define an approval-required tool.
 *
 * Creates an `ApprovalToolPair` containing:
 * - `approval`: Shown to LLM, returns `approvalRequired: true` with the approval message
 * - `execute`: Hidden, contains the actual handler, called by system after user approves
 *
 */
export function defineApprovalTool<R, Args extends Record<string, unknown>>(
  config: ApprovalToolConfig<R, Args>,
): ApprovalToolPair<R> {
  const executeToolName = `execute_${config.name}`;
  const riskLevel = config.riskLevel ?? "high-risk";

  const validator: ToolValidator<Args> =
    config.validate ?? makeZodValidator(config.parameters as z.ZodType<Args>);

  const errorMessage =
    config.approvalErrorMessage ?? `Approval required: ${config.name} requires user confirmation.`;

  // Create the approval tool (shown to LLM)
  const approvalTool = defineTool<R, Args>({
    name: config.name,
    description: config.description,
    ...(config.summary !== undefined ? { summary: config.summary } : {}),
    ...(config.tags ? { tags: config.tags } : {}),
    parameters: config.parameters,
    riskLevel,
    ...(config.resolveRiskLevel !== undefined ? { resolveRiskLevel: config.resolveRiskLevel } : {}),
    disclosure: config.disclosure,
    ...(config.egress === true ? { egress: true } : {}),
    ...(config.userSecretArguments !== undefined
      ? { userSecretArguments: config.userSecretArguments }
      : {}),
    validate: validator,
    approvalExecuteToolName: executeToolName,
    handler: (args: Args, context: ToolExecutionContext) =>
      Effect.gen(function* () {
        const approvalResult = yield* config.approvalMessage(args, context);

        // Early return: bypass approval and send result directly back to the LLM
        if (typeof approvalResult === "object" && "skipApproval" in approvalResult) {
          return approvalResult.toolResult;
        }

        // Support both string and structured { message, previewDiff } return types
        const message =
          typeof approvalResult === "string" ? approvalResult : approvalResult.message;
        const previewDiff =
          typeof approvalResult === "string" ? undefined : approvalResult.previewDiff;
        const impact = typeof approvalResult === "string" ? undefined : approvalResult.impact;
        const alwaysAsk = typeof approvalResult !== "string" && approvalResult.alwaysAsk === true;
        const rejectionMessage =
          typeof approvalResult === "string" ? undefined : approvalResult.rejectionMessage;
        return {
          success: false,
          result: {
            approvalRequired: true,
            message,
            previewDiff,
            ...(impact === undefined ? {} : { impact }),
            ...(config.editableArg === undefined ? {} : { editableArg: config.editableArg }),
            ...(typeof approvalResult !== "string" && approvalResult.writeSnapshot !== undefined
              ? { writeSnapshot: approvalResult.writeSnapshot }
              : {}),
            executeToolName: executeToolName,
            executeArgs: args as Record<string, unknown>,
            ...(alwaysAsk ? { alwaysAsk: true } : {}),
            ...(rejectionMessage === undefined ? {} : { rejectionMessage }),
          },
          error: errorMessage,
        };
      }),
  });

  // Create the execution tool (hidden, called by system)
  const executionTool = defineTool<R, Args>({
    name: executeToolName,
    description: formatExecutionToolDescription(
      `Performs the actual ${config.name} operation after user approval. This tool should only be called by the system after approval.`,
    ),
    hidden: true,
    riskLevel,
    ...(config.resolveRiskLevel !== undefined ? { resolveRiskLevel: config.resolveRiskLevel } : {}),
    disclosure: config.disclosure,
    ...(config.egress === true ? { egress: true } : {}),
    ...(config.userSecretArguments !== undefined
      ? { userSecretArguments: config.userSecretArguments }
      : {}),
    parameters: config.parameters,
    validate: validator,
    handler: config.handler,
    ...(config.createSummary ? { createSummary: config.createSummary } : {}),
    ...(config.timeoutMs !== undefined ? { timeoutMs: config.timeoutMs } : {}),
    ...(config.longRunning !== undefined ? { longRunning: config.longRunning } : {}),
  });

  return {
    approval: approvalTool,
    execute: executionTool,
    all: () => [approvalTool, executionTool] as const,
  };
}
