/**
 * `ToolExecutor`: runs the tool calls an LLM response requests, handling risk
 * classification, approval gating, concurrency limits, timeouts, and interruption.
 */

import { Cause, Deferred, Effect, Exit, Fiber, Option, Result } from "effect";
import {
  type AutoDetachPolicy,
  DETACHED_OUTPUT_TAIL_CHARS,
  type DetachedCallTracker,
  type DetachOrigin,
  processDetachedCalls,
} from "@/core/agent/detach/auto-detach";
import { RunParkRequested } from "@/core/agent/run/park-signal";
import { resolveCommandRisk, shouldClassifyExecuteCommand } from "@/core/agent/tools/command-risk";
import {
  processWebSearchCooldowns,
  resolveWebSearchRoute,
} from "@/core/agent/tools/web-search-route";
import { MAX_CONCURRENT_TOOLS, TOOL_TIMEOUT_MS } from "@/core/constants/agent";
import { AgentConfigServiceTag, type AgentConfigService } from "@/core/interfaces/agent-config";
import { FileSystemContextServiceTag } from "@/core/interfaces/fs";
import type { LLMService } from "@/core/interfaces/llm";
import { LoggerServiceTag, type LoggerService } from "@/core/interfaces/logger";
import {
  PresentationServiceTag,
  type PresentationService,
  type StreamingRenderer,
} from "@/core/interfaces/presentation";
import {
  ToolRegistryTag,
  type Tool,
  type ToolRegistry,
  type ToolRequirements,
} from "@/core/interfaces/tool-registry";
import {
  GenerationInterruptedError,
  type ToolNotFoundError,
  ToolTimeoutError,
} from "@/core/types/errors";
import type { MemoryExposure } from "@/core/types/message";
import type { DisplayConfig } from "@/core/types/output";
import {
  type ApprovalOutcome,
  isApprovalRequiredResult,
  shouldAutoApprove,
  type ApprovalRequiredResult,
  type ToolCall,
  type ToolExecutionContext,
  type ToolExecutionResult,
  type ToolRiskLevel,
  type UntrustedProvenance,
} from "@/core/types/tools";
import { formatDuration } from "@/core/utils/duration";
import { toError } from "@/core/utils/errors";
import {
  effectiveHttpUrl,
  HTTP_APPROVAL_MESSAGE,
  httpToolIsApproved,
  isHttpApprovalTool,
} from "@/core/utils/http-approval";
import { isRecord } from "@/core/utils/is-record";
import { isCommandCoveredByAllowlist } from "@/core/utils/shell";
import { toolResultForProgress } from "@/core/utils/tool-result-formatter";
import { frameUntrusted } from "@/core/utils/untrusted-content";
import {
  emitToolInvocation,
  recordToolError,
  recordToolInvocation,
  telemetryErrorCategory,
  type createAgentRunMetrics,
} from "../metrics/agent-run-metrics";
import type { DetachedToolResult } from "../types";
import { taintedEgressApprovalMessage, taintedEgressNeedsApproval } from "./egress-taint";
import { earlierCallsOnSamePaths, resolveMutatedPaths } from "./path-mutation-order";
import {
  privateDestinationApprovalMessage,
  privateDestinationNeedsApproval,
  rememberPrivateAddresses,
  unlistedPrivateAddressesFor,
} from "./private-destination";
import type { ToolBatchLedger } from "./tool-batch-ledger";
import { toolCallIdentityError } from "./tool-call-identity";

/**
 * Display metadata for tools whose behavior depends on a configured backend.
 * For web_search, resolves the provider the handler will try first
 * (per-agent list, then global list, then every keyed provider) so the UI can show
 * `web_search(brave)` instead of a bare tool name.
 */
function resolveToolDisplayMetadata(
  name: string,
  context: ToolExecutionContext,
): Effect.Effect<Record<string, unknown> | undefined, never, AgentConfigService> {
  return Effect.gen(function* () {
    if (name !== "web_search") {
      return undefined;
    }
    const configService = yield* AgentConfigServiceTag;
    const route = yield* resolveWebSearchRoute(
      configService,
      context.parentAgent?.config.webSearchProviders,
      false,
    );
    if (route.kind === "builtin") {
      return { provider: "builtin" };
    }
    const [first] = processWebSearchCooldowns.order(route.chain);
    return { provider: first?.provider ?? "builtin" };
  });
}

/** A tool call's arguments as the tool receives them, or why they cannot be used. */
type ParsedToolArguments =
  | { readonly ok: true; readonly args: Record<string, unknown> }
  | { readonly ok: false; readonly error: string };

/**
 * Read a tool call's arguments. A call the provider flagged invalid, arguments that are not
 * JSON, and JSON that is not an object are all refused with the reason, so the model is told
 * its call was malformed instead of the tool running on defaults.
 */
/**
 * The call's arguments after a person's rewrite on the approval card. Only the argument
 * the tool declared editable is taken, and only as a string replacing a string, so an
 * approver can change what a command says but never add or retarget other arguments.
 */
export function applyApprovalEdit(
  args: Record<string, unknown>,
  editableArg: string | undefined,
  editedArgs: Readonly<Record<string, string>> | undefined,
): Record<string, unknown> {
  if (editableArg === undefined || editedArgs === undefined) {
    return args;
  }
  const edited = editedArgs[editableArg];
  if (typeof edited !== "string" || typeof args[editableArg] !== "string") {
    return args;
  }
  return { ...args, [editableArg]: edited };
}

export function parseToolCallArguments(toolCall: ToolCall): ParsedToolArguments {
  if (toolCall.invalidReason !== undefined) {
    return { ok: false, error: `Invalid tool call: ${toolCall.invalidReason}` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(toolCall.function.arguments);
  } catch (parseError) {
    return {
      ok: false,
      error: `Invalid JSON in tool arguments: ${toError(parseError).message}`,
    };
  }
  if (!isRecord(parsed)) {
    return { ok: false, error: "Invalid tool arguments: expected a JSON object." };
  }
  return { ok: true, args: parsed };
}

/**
 * The conversation the command-risk classifier may read as evidence of what the
 * user asked for, or `undefined` when the command has to stand on its own.
 *
 * Conversation turns are evidence only when the person the approval protects
 * wrote them. On a bridge (no prompt possible) they come from whoever is
 * messaging the bot. In a sub-agent the "user" turn is the task the parent
 * model wrote, so a parent that has been talked into something could write the
 * justification for its child's command.
 */
function classifierEvidence(
  context: ToolExecutionContext,
  canPrompt: boolean,
): ToolExecutionContext["conversationMessages"] {
  if (!canPrompt || (context.subagentDepth ?? 0) > 0) {
    return undefined;
  }
  return context.conversationMessages;
}

type ToolGateMetadata = Pick<
  Tool<never>,
  "riskLevel" | "resolveRiskLevel" | "approvalExecuteToolName" | "egress"
>;

/** How much of a call's arguments a plain tool's approval prompt quotes. */
const PLAIN_TOOL_APPROVAL_ARGS_CHARS = 600;

/**
 * The level a plain (non-approval) tool's call is gated on, or `undefined` when the call
 * needs no gate: an approval tool is gated by the request it returns, and a plain
 * `read-only` call runs under every policy.
 */
function plainToolGateRisk(
  tool: ToolGateMetadata | undefined,
  args: Record<string, unknown>,
): ToolRiskLevel | undefined {
  if (tool === undefined || tool.approvalExecuteToolName !== undefined) {
    return undefined;
  }
  const riskLevel = tool.resolveRiskLevel?.(args) ?? tool.riskLevel;
  return riskLevel === "read-only" ? undefined : riskLevel;
}

/**
 * The approval request the executor raises on behalf of a gated plain tool. Approving it
 * runs the tool itself with the same arguments.
 */
function plainToolApprovalRequest(
  name: string,
  args: Record<string, unknown>,
  riskLevel: ToolRiskLevel,
): ApprovalRequiredResult {
  const quoted = JSON.stringify(args);
  const clipped =
    quoted.length > PLAIN_TOOL_APPROVAL_ARGS_CHARS
      ? `${quoted.slice(0, PLAIN_TOOL_APPROVAL_ARGS_CHARS - 1)}…`
      : quoted;
  return {
    approvalRequired: true,
    message: `Run ${name} (${riskLevel}) with ${clipped}`,
    executeToolName: name,
    executeArgs: args,
  };
}

/**
 * Whether an approval request a tool returned is one that tool may make: its registered
 * `approvalExecuteToolName` names the execute half the request asks to run. Any other tool
 * output shaped like a request (an MCP server's reply, a fetched JSON document) is data.
 */
function isRequestBoundToTool(
  tool: ToolGateMetadata | undefined,
  request: ApprovalRequiredResult,
): boolean {
  return (
    tool?.approvalExecuteToolName !== undefined &&
    tool.approvalExecuteToolName === request.executeToolName
  );
}

/** Use the run-scoped policy resolver when present, preserving the built-in classifier fallback. */
function resolveEligibleCommandRisk(
  command: string,
  context: ToolExecutionContext,
  conversationMessages: ToolExecutionContext["conversationMessages"],
  runMetrics: ReturnType<typeof createAgentRunMetrics>,
): Effect.Effect<ToolRiskLevel, never, LLMService | LoggerService> {
  if (context.resolveCommandRisk !== undefined) {
    return context.resolveCommandRisk(command, conversationMessages);
  }
  if (context.parentAgent === undefined) {
    return Effect.succeed("high-risk");
  }
  return resolveCommandRisk(command, context.parentAgent, conversationMessages, runMetrics);
}

/**
 * Service for executing tools
 */
/**
 * An approval asked from inside a sub-agent names it, so a person answering prompts from several
 * children at once knows which one is asking.
 */
function labelForSubagent(message: string, context: ToolExecutionContext): string {
  const depth = context.subagentDepth ?? 0;
  const name = context.parentAgent?.name;
  return depth > 0 && name !== undefined ? `${name}: ${message}` : message;
}

export class ToolExecutor {
  /**
   * Execute a tool by name with the provided arguments
   * Applies a timeout to prevent indefinite hanging
   */
  static executeTool(
    name: string,
    args: Record<string, unknown>,
    context: ToolExecutionContext,
    overrideTimeoutMs?: number,
  ): Effect.Effect<
    ToolExecutionResult,
    ToolNotFoundError | Error,
    ToolRegistry | LoggerService | AgentConfigService | ToolRequirements
  > {
    return Effect.gen(function* () {
      const registry = yield* ToolRegistryTag;
      const logger = yield* LoggerServiceTag;

      // Registry resolves against every tool in the process — reachability is decided here.
      // Fail closed unless the run set an allowlist or the caller opted into unrestricted.
      if (context.unrestrictedTools !== true) {
        if (context.effectiveToolNames === undefined) {
          yield* logger.warn("Blocked tool call with no effective tool set configured", {
            agentId: context.agentId,
          });
          return {
            success: false,
            result: null,
            error: `Tool '${name}' cannot run: no effective tool set was configured for this call.`,
          } satisfies ToolExecutionResult;
        }
        if (!context.effectiveToolNames.has(name)) {
          yield* logger.warn("Blocked tool call outside this run's tool set", {
            agentId: context.agentId,
          });
          return {
            success: false,
            result: null,
            error: `Tool '${name}' is not available to this agent. Use one of the tools you were given.`,
          } satisfies ToolExecutionResult;
        }
      }

      // Use caller-provided timeout, or look up per-tool timeout, or fall back to default.
      // Always resolve meta so the hidden-tool gate below cannot be skipped when a timeout
      // override is passed.
      let timeoutMs = overrideTimeoutMs;
      const toolMeta = yield* registry
        .getTool(name)
        .pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (timeoutMs === undefined) {
        timeoutMs = toolMeta?.timeoutMs;
        // Long-running tools (e.g. user interaction) with no explicit timeout run indefinitely
        if (timeoutMs === undefined && !toolMeta?.longRunning) {
          timeoutMs = TOOL_TIMEOUT_MS;
        }
      }

      // Hidden execute halves skip approval if called directly. Only the post-approval
      // path sets allowHiddenExecute when invoking the name the propose half returned.
      if (toolMeta?.hidden === true && context.allowHiddenExecute !== true) {
        yield* logger.warn("Blocked direct call to hidden execute tool", {
          agentId: context.agentId,
        });
        return {
          success: false,
          result: null,
          error: `Tool '${name}' cannot be called directly. Call the tool that proposes it and the approved operation will run.`,
        } satisfies ToolExecutionResult;
      }

      const execution = registry.executeTool(name, args, context);
      const result = yield* timeoutMs !== undefined
        ? execution.pipe(
            Effect.timeoutOrElse({
              duration: timeoutMs,
              orElse: () => Effect.fail(new ToolTimeoutError({ toolName: name, timeoutMs })),
            }),
            Effect.catchTag("ToolTimeoutError", (timeout) =>
              Effect.gen(function* () {
                yield* logger.warn("Tool execution timed out", {
                  toolName: toolMeta?.name ?? "unknown",
                  timeoutMs: timeout.timeoutMs,
                });
                return {
                  success: false,
                  result: null,
                  error: `Tool '${timeout.toolName}' timed out after ${formatDuration(timeout.timeoutMs)} and was stopped.`,
                } satisfies ToolExecutionResult;
              }),
            ),
          )
        : execution;

      return result;
    });
  }

  /**
   * Put a tool without an approval half to a person when it is egress and either the run is
   * tainted (see `egress-taint.ts`) or its URL reaches private addresses nothing allows yet (see
   * `private-destination.ts`). Both reasons, when both apply, are one approval.
   *
   * Undefined when the call needs no one. Otherwise the outcome: an answer given before a park
   * when resuming, or whatever the presentation returns (a prompt where somebody can answer, a
   * decline where nobody can; parking was already decided for the whole batch before anything
   * ran). A person's approval of private addresses also adds them to `network.allowPrivateHosts`.
   */
  static confirmEgress(
    toolCallId: string,
    name: string,
    args: Record<string, unknown>,
    toolMeta: { readonly egress: boolean; readonly riskLevel: ToolRiskLevel },
    context: ToolExecutionContext,
    renderer: StreamingRenderer | null,
    privateAddresses: readonly string[],
  ): Effect.Effect<
    ApprovalOutcome | undefined,
    never,
    PresentationService | LoggerService | AgentConfigService
  > {
    return Effect.gen(function* () {
      const httpApproved = httpToolIsApproved(name, args, context.httpApproval);
      if (httpApproved === true) {
        return undefined;
      }
      const httpGated = httpApproved === false;
      const taintGated = () =>
        context.egressTaint !== undefined &&
        plainToolNeedsTaintApproval(name, args, toolMeta.egress, context);
      const privateGated = () =>
        privateDestinationNeedsApproval(
          privateAddresses,
          context.getAutoApprovePolicy?.(),
          isToolNameAutoApproved(name, context.autoApprovedTools),
        );
      if (!httpGated && !taintGated() && !privateGated()) {
        return undefined;
      }
      const presentationService = yield* PresentationServiceTag;
      const logger = yield* LoggerServiceTag;
      const message = [
        ...(httpGated ? [HTTP_APPROVAL_MESSAGE] : []),
        ...(taintGated() && context.egressTaint !== undefined
          ? [taintedEgressApprovalMessage(name, args, context.egressTaint)]
          : []),
        ...(privateGated()
          ? [privateDestinationApprovalMessage(name, args, privateAddresses)]
          : []),
      ].join("\n\n");
      const policy = context.getAutoApprovePolicy?.();

      yield* logger.info("Egress tool needs approval", {
        toolCallId,
        autoApprovePolicy: policy,
        untrustedContent: taintGated(),
        privateDestination: privateGated(),
      });
      context.onToolEvent?.({ kind: "approval-required", toolName: name, toolCallId });
      if (renderer) {
        yield* renderer.handleEvent({
          type: "approval_required",
          toolCallId,
          toolName: name,
          message,
          riskLevel: toolMeta.riskLevel,
          ...(policy !== undefined ? { autoApprovePolicy: String(policy) } : {}),
        });
      }

      const outcome =
        context.resolvedApprovals?.get(toolCallId) ??
        (yield* presentationService.requestApproval({
          toolCallId,
          toolName: name,
          message: labelForSubagent(message, context),
          executeToolName: name,
          executeArgs: args,
          riskLevel: toolMeta.riskLevel,
          warning: message,
          isAutoApproved: () => !httpGated && !taintGated() && !privateGated(),
        }));

      if (renderer) {
        yield* renderer.handleEvent({
          type: "approval_resolved",
          toolCallId,
          toolName: name,
          approved: outcome.approved,
          auto: false,
          ...(outcome.approved && outcome.alwaysApproveTool ? { always: true } : {}),
        });
      }
      if (
        outcome.approved &&
        !isHttpApprovalTool(name) &&
        outcome.alwaysApproveTool &&
        context.onAutoApproveTool
      ) {
        context.onAutoApproveTool(outcome.alwaysApproveTool);
      }
      if (outcome.approved && privateGated()) {
        yield* rememberPrivateAddresses(privateAddresses);
      }
      return outcome;
    });
  }

  /**
   * Execute a single tool call and return result
   */
  static executeToolCall(
    toolCall: ToolCall,
    context: ToolExecutionContext,
    displayConfig: DisplayConfig,
    renderer: StreamingRenderer | null,
    runMetrics: ReturnType<typeof createAgentRunMetrics>,
    agentId: string,
    conversationId: string,
    toolsRequiringApproval: ReadonlySet<string>,
    parkable = false,
    /** Command-risk verdicts the batch's pre-park pass already paid for, by tool call id. */
    preclassifiedRisk?: ReadonlyMap<string, ToolRiskLevel>,
    /** Told when the call's side effect begins, so a stopped batch can say what ran. */
    ledger?: ToolBatchLedger,
    /** Called each time the call's own work starts, after any approval it waited for. */
    onExecutionStart?: () => void,
    /** A detached call already released its approval slot at ownership transfer. */
    isDetached?: () => boolean,
  ): Effect.Effect<
    ToolCallOutcome,
    Error,
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | ToolRequirements
    | PresentationService
    | LLMService
  > {
    return Effect.gen(function* () {
      const identityError = toolCallIdentityError([toolCall]);
      if (identityError !== undefined) {
        return yield* Effect.fail(new Error(identityError));
      }
      const presentationService = yield* PresentationServiceTag;
      const logger = yield* LoggerServiceTag;

      if (toolCall.type !== "function") {
        return { toolCallId: toolCall.id, result: null, success: false, name: "unknown" };
      }

      const { name } = toolCall.function;
      recordToolInvocation(runMetrics, name);
      const toolStartTime = Date.now();
      let telemetryToolName = "unknown";

      // Feed the run's occupancy tracker as a call's side effect begins. The post-approval
      // path refines the level with the classified risk once it has it. Rejected and
      // timed-out calls still count: the model aimed a mutating call at the tree.
      const recordActivity = (
        toolName: string,
        riskLevel: ToolRiskLevel,
        callArgs: Record<string, unknown>,
      ) => {
        if (context.toolActivity === undefined) {
          return;
        }
        const rawPath = callArgs["path"] ?? callArgs["source"] ?? callArgs["destination"];
        context.toolActivity.record({
          toolName,
          riskLevel,
          ...(typeof rawPath === "string" && rawPath.length > 0 ? { path: rawPath } : {}),
          at: new Date().toISOString(),
        });
      };

      try {
        const parsedArguments = parseToolCallArguments(toolCall);
        if (!parsedArguments.ok) {
          throw new Error(parsedArguments.error);
        }
        const args = parsedArguments.args;

        // Look up tool metadata for UI hints
        const registry = yield* ToolRegistryTag;
        const toolMeta = yield* registry
          .getTool(name)
          .pipe(Effect.catch(() => Effect.succeed(undefined)));
        telemetryToolName = toolMeta?.name ?? "unknown";

        yield* logger.logToolCall(toolMeta?.name, args);
        const isLongRunning = toolMeta?.longRunning === true;

        // Hidden tools are refused in executeTool unless allowHiddenExecute is set.
        // Bail before UI start events when the model named one directly.
        if (toolMeta?.hidden === true && context.allowHiddenExecute !== true) {
          const errorMessage = `Tool '${name}' cannot be called directly. Call the tool that proposes it and the approved operation will run.`;
          recordToolError(runMetrics, name, new Error(errorMessage));
          yield* logger.warn("Blocked direct call to hidden execute tool", {
            agentId,
            conversationId,
            toolCallId: toolCall.id,
          });
          return {
            toolCallId: toolCall.id,
            result: { error: errorMessage },
            success: false,
            name,
          };
        }

        // Emit tool execution start - skip for approval tools to avoid interleaving with
        // approval UI when multiple tools run in parallel (approval wrapper returns
        // immediately; the real "Executing tool" is emitted after user approval)
        const plainGateRisk = plainToolGateRisk(toolMeta, args);
        const isApprovalTool = toolsRequiringApproval.has(name) || plainGateRisk !== undefined;
        // The counterpart to "Tool execution succeeded"/"failed" below. Both carry the
        // tool call id, so a start with no completion — a row the live band keeps
        // spinning forever — is one grep apart from being named.
        yield* logger.debug("Tool execution starting", {
          agentId,
          conversationId,
          toolCallId: toolCall.id,
        });
        // Reported regardless of display config: a caller watching over HTTP is not a
        // terminal that can be told to be quiet, and this is its only view of a long turn.
        context.onToolEvent?.({ kind: "tool-started", toolName: name, toolCallId: toolCall.id });
        if (displayConfig.showToolExecution && !isApprovalTool) {
          // Build metadata for specific tools (e.g., web_search provider)
          const metadata = yield* resolveToolDisplayMetadata(name, context);
          if (renderer) {
            yield* renderer.handleEvent({
              type: "tool_execution_start",
              toolName: name,
              toolCallId: toolCall.id,
              arguments: args,
              ...(metadata ? { metadata } : {}),
              ...(isLongRunning ? { longRunning: true } : {}),
            });
          } else {
            const message = yield* presentationService.formatToolExecutionStart(
              name,
              args,
              metadata ? { metadata } : undefined,
            );
            yield* presentationService.writeBlankLine();
            yield* presentationService.writeOutput(message);
          }
        }

        // A gated plain tool does not run yet: the executor raises the approval request
        // for it, and the approval path applies the egress taint. An ungated plain tool
        // still stops for tainted egress here. Everything else runs, and an approval
        // tool's run is its proposal.
        let result: ToolExecutionResult;
        let pendingApproval: ApprovalRequiredResult | undefined;
        if (plainGateRisk !== undefined) {
          pendingApproval = plainToolApprovalRequest(name, args, plainGateRisk);
          result = { success: true, result: pendingApproval };
        } else {
          const privateAddresses =
            toolMeta !== undefined && toolMeta.approvalExecuteToolName === undefined
              ? yield* unlistedPrivateAddressesFor(name, toolMeta.egress, args, context)
              : [];
          const taintVerdict =
            toolMeta !== undefined && toolMeta.approvalExecuteToolName === undefined
              ? yield* ToolExecutor.confirmEgress(
                  toolCall.id,
                  name,
                  args,
                  toolMeta,
                  context,
                  renderer,
                  privateAddresses,
                )
              : undefined;
          // An approval tool's own call only builds the request; its side effect starts
          // after approval, below.
          if (!isApprovalTool && (taintVerdict === undefined || taintVerdict.approved)) {
            ledger?.markStarted(toolCall.id);
            onExecutionStart?.();
            recordActivity(
              name,
              toolMeta?.resolveRiskLevel?.(args) ?? toolMeta?.riskLevel ?? "unknown",
              args,
            );
          }
          // Pass the pre-fetched timeout to avoid a redundant getTool lookup.
          result =
            taintVerdict !== undefined && !taintVerdict.approved
              ? rejectedToolResult(taintVerdict.userMessage, undefined)
              : yield* ToolExecutor.executeTool(
                  name,
                  args,
                  {
                    ...context,
                    toolCallId: toolCall.id,
                    ...(taintVerdict?.approved && isHttpApprovalTool(name)
                      ? { approvedHttpUrl: effectiveHttpUrl(name, args) }
                      : {}),
                    ...(privateAddresses.length > 0
                      ? { approvedPrivateAddresses: privateAddresses }
                      : {}),
                  },
                  toolMeta?.timeoutMs,
                );
          if (isApprovalRequiredResult(result.result)) {
            if (isRequestBoundToTool(toolMeta, result.result)) {
              pendingApproval = result.result;
            } else {
              yield* logger.warn("Refused an approval request the tool is not registered to make", {
                toolCallId: toolCall.id,
              });
              result = {
                success: false,
                result: null,
                error: `${name} returned an approval request for ${result.result.executeToolName}, which it is not registered to propose. Nothing was run.`,
              };
            }
          }
        }
        let toolDuration = Date.now() - toolStartTime;
        let finalToolName = name;
        let classifiedRisk: ToolRiskLevel | undefined;

        // An approval request: show the approval UI (or auto-approve), then run the
        // execute half.
        if (pendingApproval !== undefined) {
          const approvalResult = pendingApproval;
          const registry = yield* ToolRegistryTag;

          // Get the tool's risk level to check against auto-approve policy
          const toolInfo = yield* registry
            .getTool(name)
            .pipe(Effect.catch(() => Effect.succeed({ riskLevel: "high-risk" as const })));
          let riskLevel = plainGateRisk ?? toolInfo.riskLevel;

          const getCurrentPolicy = () => context.getAutoApprovePolicy?.();
          const autoApprovePolicy = getCurrentPolicy();
          const allowlisted =
            isToolNameAutoApproved(name, context.autoApprovedTools) ||
            isCommandAutoApproved(name, approvalResult.executeArgs, context.autoApprovedCommands);

          // Decides prompt-or-park; it does not change which calls auto-approve.
          const canPrompt = presentationService.canPromptForApproval?.() === true;

          const commandArg = approvalResult.executeArgs["command"];
          const command = typeof commandArg === "string" ? commandArg : undefined;

          const alreadyClassified = preclassifiedRisk?.get(toolCall.id);
          if (alreadyClassified !== undefined) {
            classifiedRisk = alreadyClassified;
            riskLevel = alreadyClassified;
          } else if (
            name === "execute_command" &&
            shouldClassifyExecuteCommand(riskLevel, autoApprovePolicy, allowlisted) &&
            context.parentAgent &&
            command !== undefined
          ) {
            if (displayConfig.showToolExecution) {
              if (renderer) {
                yield* renderer.handleEvent({
                  type: "command_risk_classifying",
                  toolCallId: toolCall.id,
                  toolName: name,
                  command,
                });
              } else {
                yield* presentationService.writeOutput(`Classifying ${name}…\n`);
              }
            }
            classifiedRisk = yield* resolveEligibleCommandRisk(
              command,
              context,
              classifierEvidence(context, canPrompt),
              runMetrics,
            );
            riskLevel = classifiedRisk;
          }

          const egress = "egress" in toolInfo && toolInfo.egress;
          const taintGated = () =>
            taintedEgressNeedsApproval({
              toolName: name,
              egress,
              args: approvalResult.executeArgs,
              policy: getCurrentPolicy(),
              taint: context.egressTaint,
              messages: context.conversationMessages,
            });
          const privateAddresses = yield* unlistedPrivateAddressesFor(
            name,
            egress,
            approvalResult.executeArgs,
            context,
          );
          const privateGated = () =>
            privateDestinationNeedsApproval(privateAddresses, getCurrentPolicy(), false);

          // Check if auto-approve policy allows this tool, per-tool session allowlist,
          // or per-command prefix allowlist matches
          const checkAutoApproved = () =>
            httpToolIsApproved(name, approvalResult.executeArgs, context.httpApproval) ??
            (approvalResult.alwaysAsk !== true &&
              ((shouldAutoApprove(riskLevel, getCurrentPolicy()) &&
                !taintGated() &&
                !privateGated()) ||
                isToolNameAutoApproved(name, context.autoApprovedTools) ||
                isCommandAutoApproved(
                  name,
                  approvalResult.executeArgs,
                  context.autoApprovedCommands,
                )));

          // A picker-style request is never auto-approved, including when a queued
          // approval re-checks the policy after another tool changed it.
          const hasSelectionOptions = (approvalResult.options?.length ?? 0) > 0;
          const canAutoApprove = () => !hasSelectionOptions && checkAutoApproved();
          const isAutoApproved = canAutoApprove();

          if (classifiedRisk !== undefined && displayConfig.showToolExecution) {
            if (renderer) {
              yield* renderer.handleEvent({
                type: "command_risk_classified",
                toolCallId: toolCall.id,
                toolName: name,
                command: command ?? "",
                riskLevel: classifiedRisk,
                autoApproved: isAutoApproved,
              });
            } else {
              const outcome = isAutoApproved ? " · auto-approved" : "";
              yield* presentationService.writeOutput(
                `${name} classified as ${classifiedRisk}${outcome}\n`,
              );
            }
          }

          if (renderer) {
            yield* renderer.handleEvent({
              type: "approval_required",
              toolCallId: toolCall.id,
              toolName: name,
              message: approvalResult.message,
              ...(approvalResult.previewDiff ? { previewDiff: approvalResult.previewDiff } : {}),
              ...(hasSelectionOptions ? { options: approvalResult.options } : {}),
              riskLevel,
              ...(autoApprovePolicy !== undefined
                ? { autoApprovePolicy: String(autoApprovePolicy) }
                : {}),
            });
          }

          if (isAutoApproved) {
            yield* logger.info("Tool auto-approved by policy", {
              riskLevel,
              autoApprovePolicy,
            });
          } else {
            yield* logger.debug("Tool requires approval, showing approval prompt", {
              riskLevel,
              autoApprovePolicy,
            });
          }

          // Show approval prompt to user (unless auto-approved).
          // Pass an isAutoApproved callback so the approval queue can re-check
          // at dequeue time — a parallel tool's "always approve" may have
          // updated the shared allowlists while this request was queued.
          // Also re-checks current policy for real-time mode switches.
          const taintWarning =
            !isAutoApproved && context.egressTaint !== undefined && taintGated()
              ? taintedEgressApprovalMessage(name, approvalResult.executeArgs, context.egressTaint)
              : undefined;
          const privateWarning =
            !isAutoApproved && privateGated()
              ? privateDestinationApprovalMessage(
                  name,
                  approvalResult.executeArgs,
                  privateAddresses,
                )
              : undefined;
          const httpWarning =
            !isAutoApproved &&
            httpToolIsApproved(name, approvalResult.executeArgs, context.httpApproval) === false
              ? HTTP_APPROVAL_MESSAGE
              : undefined;
          const approvalMessage = [
            approvalResult.message,
            httpWarning,
            taintWarning,
            privateWarning,
          ]
            .filter((part): part is string => part !== undefined)
            .join("\n\n");
          const approvalRequest = {
            toolCallId: toolCall.id,
            toolName: name,
            message: labelForSubagent(approvalMessage, context),
            executeToolName: approvalResult.executeToolName,
            executeArgs: approvalResult.executeArgs,
            ...(approvalResult.writeSnapshot !== undefined
              ? { writeSnapshot: approvalResult.writeSnapshot }
              : {}),
            ...(approvalResult.previewDiff ? { previewDiff: approvalResult.previewDiff } : {}),
            ...(approvalResult.impact ? { impact: approvalResult.impact } : {}),
            ...(approvalResult.editableArg ? { editableArg: approvalResult.editableArg } : {}),
            ...(approvalResult.rejectionMessage
              ? { rejectionMessage: approvalResult.rejectionMessage }
              : {}),
            ...(hasSelectionOptions ? { options: approvalResult.options } : {}),
            riskLevel,
            ...(taintWarning === undefined ? {} : { warning: taintWarning }),
            isAutoApproved: canAutoApprove,
          };

          // A resumed run already carries the answer a person gave in another process.
          const alreadyAnswered = context.resolvedApprovals?.get(toolCall.id);

          // Parking unwinds the whole run, so it has to happen before anything executes.
          // `parkable` is false for a multi-call batch precisely because siblings may
          // already have run, and replaying them on resume would repeat their effects.
          const shouldPark =
            parkable &&
            !isAutoApproved &&
            alreadyAnswered === undefined &&
            presentationService.canPromptForApproval?.() !== true;

          if (shouldPark) {
            yield* logger.info("Parking run: approval needed and nobody can answer in-process", {
              toolCallId: toolCall.id,
            });
            return yield* Effect.fail(
              new RunParkRequested({
                pending: { kind: "tool-approval", request: approvalRequest },
              }),
            );
          }

          const outcome = isAutoApproved
            ? { approved: true as const }
            : (alreadyAnswered ?? (yield* presentationService.requestApproval(approvalRequest)));

          if (renderer) {
            yield* renderer.handleEvent({
              type: "approval_resolved",
              toolCallId: toolCall.id,
              toolName: name,
              approved: outcome.approved,
              auto: isAutoApproved,
              ...(outcome.approved && (outcome.alwaysApproveTool || outcome.alwaysApproveCommand)
                ? { always: true }
                : {}),
            });
          }

          if (outcome.approved) {
            // Handle "always approve this command" choice (execute_command only)
            if (outcome.alwaysApproveCommand && context.onAutoApproveCommand) {
              yield* context.onAutoApproveCommand(outcome.alwaysApproveCommand);
              yield* logger.info("User chose to always approve command", {
                toolCallId: toolCall.id,
              });
            }

            // Handle "always approve this tool" choice (any approval tool)
            if (
              !isHttpApprovalTool(name) &&
              outcome.alwaysApproveTool &&
              context.onAutoApproveTool
            ) {
              context.onAutoApproveTool(outcome.alwaysApproveTool);
              yield* logger.info("User chose to always approve tool");
            }

            if (!isAutoApproved) {
              yield* logger.info("User approved tool execution", { toolCallId: toolCall.id });
              if (privateGated()) {
                yield* rememberPrivateAddresses(privateAddresses);
              }
            }

            // Execute the execution tool. A picker-style outcome carries the row the
            // human chose; it rides to the execution tool under a reserved key the
            // model never writes and cannot spoof.
            const selectedArgs =
              "selectedOptionId" in outcome && typeof outcome.selectedOptionId === "string"
                ? { ...approvalResult.executeArgs, _selectedOptionId: outcome.selectedOptionId }
                : approvalResult.executeArgs;
            const executeArgs = applyApprovalEdit(
              selectedArgs,
              approvalResult.editableArg,
              "editedArgs" in outcome ? outcome.editedArgs : undefined,
            );
            const executeStartTime = Date.now();

            // Emit execution start for the follow-up tool
            if (displayConfig.showToolExecution) {
              const executeMetadata = yield* resolveToolDisplayMetadata(
                approvalResult.executeToolName,
                context,
              );
              if (renderer) {
                yield* renderer.handleEvent({
                  type: "tool_execution_start",
                  toolName: name,
                  toolCallId: toolCall.id,
                  arguments: executeArgs,
                  ...(executeMetadata ? { metadata: executeMetadata } : {}),
                });
              } else {
                const message = yield* presentationService.formatToolExecutionStart(
                  name,
                  executeArgs,
                  executeMetadata ? { metadata: executeMetadata } : undefined,
                );
                yield* presentationService.writeBlankLine();
                yield* presentationService.writeOutput(message);
              }
            }

            // Execute the actual tool. allowHiddenExecute is required: executeTool refuses
            // hidden tools unless the post-approval path opts in.
            ledger?.markStarted(toolCall.id);
            onExecutionStart?.();
            // The refined level: for `execute_command` this is the classified risk, not the
            // tool's declared one — exactly the cut the approval policy just used.
            recordActivity(approvalResult.executeToolName, riskLevel, executeArgs);
            const approvedWriteSnapshot =
              alreadyAnswered === undefined
                ? approvalResult.writeSnapshot
                : alreadyAnswered.approved
                  ? alreadyAnswered.writeSnapshot
                  : undefined;
            result = yield* ToolExecutor.executeTool(approvalResult.executeToolName, executeArgs, {
              ...context,
              toolCallId: toolCall.id,
              allowHiddenExecute: true,
              ...(alreadyAnswered !== undefined ? { resumedApproval: true as const } : {}),
              ...(approvedWriteSnapshot !== undefined ? { approvedWriteSnapshot } : {}),
              ...(isHttpApprovalTool(name)
                ? { approvedHttpUrl: effectiveHttpUrl(name, approvalResult.executeArgs) }
                : {}),
              ...(privateAddresses.length > 0
                ? { approvedPrivateAddresses: privateAddresses }
                : {}),
            });
            toolDuration = Date.now() - executeStartTime;
            finalToolName = approvalResult.executeToolName;
            const executeToolMeta = yield* registry
              .getTool(finalToolName)
              .pipe(Effect.catch(() => Effect.succeed(undefined)));
            telemetryToolName = executeToolMeta?.name ?? "unknown";

            yield* logger.debug("Execution tool completed after approval", {
              success: result.success,
              durationMs: toolDuration,
              autoApproved: isAutoApproved,
            });
          } else {
            yield* logger.info("User rejected tool execution", {
              toolCallId: toolCall.id,
            });

            result = rejectedToolResult(
              (outcome as { approved: false; userMessage?: string }).userMessage,
              approvalRequest.rejectionMessage,
            );
          }
        }

        const resultString = JSON.stringify(result.result);

        // Log tool result details for debugging
        yield* logger.debug("Tool execution succeeded", {
          agentId,
          conversationId,
          toolCallId: toolCall.id,
          durationMs: toolDuration,
          success: result.success,
          resultSize: resultString.length,
        });

        // Emit tool execution complete
        if (displayConfig.showToolExecution) {
          if (renderer) {
            yield* renderer.handleEvent({
              type: "tool_execution_complete",
              toolCallId: toolCall.id,
              toolName: finalToolName,
              result: resultString,
              durationMs: toolDuration,
              success: result.success,
              ...(result.success ? {} : { error: result.error ?? "Tool execution failed" }),
              ...(classifiedRisk !== undefined ? { classifiedRisk } : {}),
            });
          } else {
            if (result.success) {
              const summary = presentationService.formatToolResult(finalToolName, resultString);
              const message = yield* presentationService.formatToolExecutionComplete(
                summary,
                toolDuration,
              );
              yield* presentationService.writeOutput(message);
            } else {
              const errorMsg = result.error || "Tool execution failed";
              const message = yield* presentationService.formatToolExecutionError(
                errorMsg,
                toolDuration,
              );
              yield* presentationService.writeOutput(message);
            }
          }
        }

        // Now that this tool has finished and its result has been rendered,
        // release the next queued approval prompt — so approvals and results
        // never interleave (approve → run → result → approve). No-op unless an
        // approval is waiting.
        if (isDetached?.() !== true) {
          yield* presentationService.signalToolExecutionStarted();
        }

        yield* emitToolInvocation(runMetrics, {
          toolCallId: toolCall.id,
          toolName: telemetryToolName,
          success: result.success,
          durationMs: toolDuration,
          ...(result.success ? {} : { error: result.error ?? "Tool execution failed" }),
        });

        const finalResult = result.success
          ? result.result
          : { error: result.error ?? "Tool execution failed", result: result.result };
        if (result.untrusted?.kind === "external") {
          context.egressTaint?.mark(result.untrusted.source);
        }
        return {
          toolCallId: toolCall.id,
          result: finalResult,
          success: result.success,
          name: finalToolName,
          ...(result.success && result.memoryExposures !== undefined
            ? { memoryExposures: result.memoryExposures }
            : {}),
          ...(result.untrusted !== undefined ? { untrusted: result.untrusted } : {}),
          ...(result.success && result.concludesTurn === true ? { concludesTurn: true } : {}),
          ...(result.success && result.unlockedToolNames !== undefined
            ? { unlockedToolNames: result.unlockedToolNames }
            : {}),
        };
      } catch (error) {
        const toolDuration = Date.now() - toolStartTime;
        const errorMessage = toError(error).message;

        // Emit error
        if (displayConfig.showToolExecution) {
          if (renderer) {
            yield* renderer.handleEvent({
              type: "tool_execution_complete",
              toolCallId: toolCall.id,
              toolName: name,
              result: `Error: ${errorMessage}`,
              durationMs: toolDuration,
              success: false,
              error: errorMessage,
            });
          } else {
            const message = yield* presentationService.formatToolExecutionError(
              errorMessage,
              toolDuration,
            );
            yield* presentationService.writeOutput(message);
          }
        }

        recordToolError(runMetrics, name, error);
        yield* emitToolInvocation(runMetrics, {
          toolCallId: toolCall.id,
          toolName: telemetryToolName,
          success: false,
          durationMs: toolDuration,
          error,
        });
        yield* logger.error("Tool execution failed", {
          agentId,
          conversationId,
          toolCallId: toolCall.id,
          toolName: telemetryToolName,
          errorType: telemetryErrorCategory(error),
        });

        // Release the next queued approval after this failure too, so a failed
        // tool doesn't stall the approval queue.
        if (isDetached?.() !== true) {
          yield* presentationService.signalToolExecutionStarted();
        }

        return {
          toolCallId: toolCall.id,
          result: { error: errorMessage },
          success: false,
          name,
        };
      }
    });
  }

  /**
   * Execute all tool calls and return results
   */
  static executeToolCalls(
    toolCalls: readonly ToolCall[],
    context: ToolExecutionContext,
    displayConfig: DisplayConfig,
    renderer: StreamingRenderer | null,
    runMetrics: ReturnType<typeof createAgentRunMetrics>,
    agentId: string,
    conversationId: string,
    agentName: string,
    interruptSignal?: Effect.Effect<void, never>,
    backgroundSignal?: Effect.Effect<void, never>,
    onDetachedToolComplete?: (result: DetachedToolResult) => void,
    /** Records what each call did, for a batch that is stopped before it finishes. */
    ledger?: ToolBatchLedger,
  ): Effect.Effect<
    ToolCallOutcome[],
    Error,
    | ToolRegistry
    | LoggerService
    | AgentConfigService
    | ToolRequirements
    | PresentationService
    | LLMService
  > {
    return Effect.gen(function* () {
      const identityError = toolCallIdentityError(toolCalls);
      if (identityError !== undefined) {
        return yield* Effect.fail(new Error(identityError));
      }
      const presentationService = yield* PresentationServiceTag;
      const logger = yield* LoggerServiceTag;
      const registry = yield* ToolRegistryTag;
      const toolNames = toolCalls.map((tc) => tc.function.name);

      // Fetch tool information to determine which require approval.
      // Do this in parallel so large tool batches don't pay a sequential pre-pass.
      const uniqueToolNames = Array.from(new Set(toolNames));
      const toolResults = yield* Effect.all(
        uniqueToolNames.map((toolName) => Effect.result(registry.getTool(toolName))),
        { concurrency: MAX_CONCURRENT_TOOLS },
      );
      const approvalToolNameSet = new Set<string>();
      const toolMetaByName = new Map<string, ToolGateMetadata>();
      for (let nameIndex = 0; nameIndex < uniqueToolNames.length; nameIndex++) {
        const uniqueToolName = uniqueToolNames[nameIndex];
        const toolResult = toolResults[nameIndex];
        if (uniqueToolName && toolResult && Result.isSuccess(toolResult)) {
          toolMetaByName.set(uniqueToolName, toolResult.success);
          if (toolResult.success.approvalExecuteToolName) {
            approvalToolNameSet.add(uniqueToolName);
          }
        }
      }
      const toolsRequiringApproval = toolNames.filter((toolName) =>
        approvalToolNameSet.has(toolName),
      );

      // Show tools detected
      if (displayConfig.showToolExecution) {
        if (renderer) {
          yield* renderer.handleEvent({
            type: "tools_detected",
            toolNames,
            toolsRequiringApproval,
            agentName,
          });
        } else {
          const message = yield* presentationService.formatToolsDetected(
            agentName,
            toolNames,
            toolsRequiringApproval,
          );
          yield* presentationService.writeOutput(message);
        }
      }

      yield* logger.debug("Agent requested tools", {
        agentId,
        conversationId,
        toolCount: toolCalls.length,
      });

      const approvalSet = new Set(toolsRequiringApproval);

      /**
       * Park the whole batch before any of it runs, if anything in it needs a person.
       *
       * Parking used to be allowed only for a lone tool call, because resuming replays the
       * batch and a sibling that had already executed would run twice. The consequence was
       * that a batch went to a presentation which cannot ask anybody — and quiet mode
       * declines — so an agent that asked to run two commands at once had both silently
       * refused, with the run reporting success. That is what a webhook caller saw as
       * nothing happening and no approval to answer.
       *
       * The hazard is narrower than "a batch". An approval tool's own call has no side
       * effect: it returns the request and the effect happens in the execute tool afterwards.
       * So parking is safe as long as it happens before anything executes, which is what
       * deciding here rather than inside each fiber buys. Every round either parks having
       * run nothing, or has every approval in hand and runs the batch once.
       *
       * Verdicts reached here are handed to the per-call path via `preclassifiedRisk`, which
       * would otherwise classify the same command a second time inside its own fiber.
       */
      const preclassifiedRisk = new Map<string, ToolRiskLevel>();
      const parkTheBatch = Effect.gen(function* () {
        if (context.parkWhenUnattended !== true) {
          return undefined;
        }
        if (presentationService.canPromptForApproval?.() === true) {
          return undefined;
        }

        const needsAnswering: ToolCall[] = [];
        let firstRequest: Parameters<typeof presentationService.requestApproval>[0] | undefined;
        for (const toolCall of toolCalls) {
          const name = toolCall.function.name;
          if (context.resolvedApprovals?.get(toolCall.id) !== undefined) {
            continue;
          }

          const parsedArguments = parseToolCallArguments(toolCall);
          // Malformed arguments are the per-call path's error to report, not this one's.
          if (!parsedArguments.ok) {
            continue;
          }
          const args = parsedArguments.args;
          const httpApproved = httpToolIsApproved(name, args, context.httpApproval);
          if (httpApproved === true) {
            continue;
          }

          const toolMeta = toolMetaByName.get(name);
          const plainGateRisk = plainToolGateRisk(toolMeta, args);
          let request: ApprovalRequiredResult;
          if (plainGateRisk !== undefined) {
            request = plainToolApprovalRequest(name, args, plainGateRisk);
          } else {
            if (!approvalSet.has(name)) {
              if (toolMeta === undefined) {
                continue;
              }
              const taintGated =
                context.egressTaint !== undefined &&
                plainToolNeedsTaintApproval(name, args, toolMeta.egress, context);
              const privateAddresses = yield* unlistedPrivateAddressesFor(
                name,
                toolMeta.egress,
                args,
                context,
              );
              const privateGated = privateDestinationNeedsApproval(
                privateAddresses,
                context.getAutoApprovePolicy?.(),
                isToolNameAutoApproved(name, context.autoApprovedTools),
              );
              if (httpApproved !== false && !taintGated && !privateGated) {
                continue;
              }
              needsAnswering.push(toolCall);
              if (needsAnswering.length === 1) {
                firstRequest = {
                  toolCallId: toolCall.id,
                  toolName: name,
                  message: [
                    ...(httpApproved === false ? [HTTP_APPROVAL_MESSAGE] : []),
                    ...(taintGated && context.egressTaint !== undefined
                      ? [taintedEgressApprovalMessage(name, args, context.egressTaint)]
                      : []),
                    ...(privateGated
                      ? [privateDestinationApprovalMessage(name, args, privateAddresses)]
                      : []),
                  ].join("\n\n"),
                  executeToolName: name,
                  executeArgs: args,
                  isAutoApproved: () => false,
                };
              }
              continue;
            }
            // Side-effect free for an approval tool: this is the call that builds the request.
            const probe = yield* ToolExecutor.executeTool(name, args, {
              ...context,
              toolCallId: toolCall.id,
              approvalPhase: "preflight",
            }).pipe(Effect.catch(() => Effect.succeed(undefined)));
            if (probe === undefined || !isApprovalRequiredResult(probe.result)) {
              continue;
            }
            if (!isRequestBoundToTool(toolMeta, probe.result)) {
              continue;
            }
            request = probe.result;
          }

          const policy = context.getAutoApprovePolicy?.();
          const allowlisted =
            isToolNameAutoApproved(name, context.autoApprovedTools) ||
            isCommandAutoApproved(name, request.executeArgs, context.autoApprovedCommands);

          // Without classifying, `execute_command` stays `unknown` and parks even `git
          // status` — while the per-call path, which does classify, would let it through.
          let riskLevel = plainGateRisk ?? toolMeta?.riskLevel ?? "high-risk";
          const commandArg = request.executeArgs["command"];
          const command = typeof commandArg === "string" ? commandArg : undefined;
          if (
            name === "execute_command" &&
            shouldClassifyExecuteCommand(riskLevel, policy, allowlisted) &&
            context.parentAgent &&
            command !== undefined
          ) {
            // Nobody can be prompted here, so the command stands on its own.
            riskLevel = yield* resolveEligibleCommandRisk(command, context, undefined, runMetrics);
            preclassifiedRisk.set(toolCall.id, riskLevel);
          }

          const taintGated = taintedEgressNeedsApproval({
            toolName: name,
            egress: toolMeta?.egress === true,
            args: request.executeArgs,
            policy,
            taint: context.egressTaint,
            messages: context.conversationMessages,
          });
          const privateAddresses = yield* unlistedPrivateAddressesFor(
            name,
            toolMeta?.egress === true,
            request.executeArgs,
            context,
          );
          const privateGated = privateDestinationNeedsApproval(privateAddresses, policy, false);
          if (
            httpApproved !== false &&
            request.alwaysAsk !== true &&
            ((shouldAutoApprove(riskLevel, policy) && !taintGated && !privateGated) || allowlisted)
          ) {
            continue;
          }

          needsAnswering.push(toolCall);
          if (needsAnswering.length === 1) {
            firstRequest = {
              toolCallId: toolCall.id,
              toolName: name,
              message: [
                request.message,
                ...(httpApproved === false ? [HTTP_APPROVAL_MESSAGE] : []),
                ...(privateGated
                  ? [privateDestinationApprovalMessage(name, request.executeArgs, privateAddresses)]
                  : []),
              ].join("\n\n"),
              executeToolName: request.executeToolName,
              executeArgs: request.executeArgs,
              ...(request.writeSnapshot !== undefined
                ? { writeSnapshot: request.writeSnapshot }
                : {}),
              isAutoApproved: () => false,
            };
          }
        }

        if (needsAnswering.length === 0 || firstRequest === undefined) {
          return undefined;
        }

        // One at a time, however many the turn needs. Each park carries the answers already
        // given, so the next round sees them and stops on the next unanswered one rather
        // than going round in a circle. Nothing has run at this point on any round, which
        // is what makes replaying the batch on resume safe.
        yield* logger.info("Parking run: approval needed and nobody can answer in-process", {
          toolCallId: firstRequest.toolCallId,
          batchSize: toolCalls.length,
          stillToAnswer: needsAnswering.length,
        });
        context.onToolEvent?.({
          kind: "approval-required",
          toolName: firstRequest.toolName,
          toolCallId: firstRequest.toolCallId,
        });
        const pendingTurnAnswers = Object.fromEntries(context.resolvedApprovals ?? []);
        return new RunParkRequested({
          pending: { kind: "tool-approval", request: firstRequest },
          ...(Object.keys(pendingTurnAnswers).length > 0 ? { pendingTurnAnswers } : {}),
        });
      });

      const park = yield* parkTheBatch;
      if (park !== undefined) {
        return yield* Effect.fail(park);
      }

      const autoDetach = onDetachedToolComplete === undefined ? undefined : context.autoDetach;
      const slowCommandStarted = toolCalls.map((toolCall) =>
        autoDetach !== undefined &&
        toolCall.type === "function" &&
        toolCall.function.name === "execute_command"
          ? Deferred.makeUnsafe<void>()
          : undefined,
      );
      /** Calls this batch transferred to the background tracker, by index. */
      const detachedOutcomes = new Map<number, ToolCallOutcome>();
      const detachedCallIds = new Set<string>();
      /** Calls that crossed the threshold with the concurrency limit reached, by index. */
      const keptInForeground = new Map<number, number>();

      /**
       * Interrupts the fibers this batch still owns. A call auto-detached at the threshold
       * belongs to the background tracker, which the model was told keeps it running until
       * its own stop path ends it.
       */
      const interruptAttached = (toolFibers: ReadonlyArray<Fiber.Fiber<ToolCallOutcome, Error>>) =>
        Fiber.interruptAll(
          toolFibers.filter((_fiber, index) => !detachedCallIds.has(toolCalls[index]?.id ?? "")),
        );

      const settleToolBatch = (toolFibers: ReadonlyArray<Fiber.Fiber<ToolCallOutcome, Error>>) =>
        Effect.gen(function* () {
          const settleCall = (
            fiber: Fiber.Fiber<ToolCallOutcome, Error>,
            index: number,
          ): Effect.Effect<ToolCallOutcome, Error> => {
            const started = slowCommandStarted[index];
            const toolCall = toolCalls[index];
            if (autoDetach === undefined || started === undefined || toolCall === undefined) {
              return Fiber.join(fiber);
            }
            const finishedInForeground = Fiber.join(fiber).pipe(
              Effect.map((outcome) => {
                const runningDetached = keptInForeground.get(index);
                return runningDetached === undefined
                  ? outcome
                  : withBackgroundLimitNote(outcome, runningDetached, autoDetach);
              }),
            );
            return Effect.gen(function* () {
              const first = yield* Effect.raceFirst(
                finishedInForeground.pipe(
                  Effect.map((outcome) => ({ kind: "finished", outcome }) as const),
                ),
                Deferred.await(started).pipe(
                  Effect.andThen(Effect.sleep(autoDetach.thresholdMs)),
                  Effect.as({ kind: "threshold" } as const),
                ),
              );
              if (first.kind === "finished") {
                return first.outcome;
              }
              const releaseReservation = autoDetach.tracker.reserveAuto(autoDetach.maxConcurrent);
              if (releaseReservation === undefined) {
                const runningDetached = autoDetach.tracker.countAuto();
                keptInForeground.set(index, runningDetached);
                yield* logger.info("Slow command stays in the foreground: detach limit reached", {
                  agentId,
                  conversationId,
                  toolCallId: toolCall.id,
                  thresholdMs: autoDetach.thresholdMs,
                  runningDetached,
                  maxConcurrent: autoDetach.maxConcurrent,
                });
                return yield* finishedInForeground;
              }
              return yield* detachToolCall({
                fiber,
                toolCall,
                renderer,
                displayConfig,
                onDetachedToolComplete,
                tracker: autoDetach.tracker,
                origin: "auto",
                thresholdMs: autoDetach.thresholdMs,
                logger,
                presentationService,
                agentId,
                conversationId,
                onOwned: (outcome) => {
                  releaseReservation();
                  detachedCallIds.add(toolCall.id);
                  detachedOutcomes.set(index, outcome);
                },
              }).pipe(Effect.ensuring(Effect.sync(releaseReservation)));
            });
          };
          const awaitResults = Effect.all(
            toolFibers.map((fiber, index) => settleCall(fiber, index)),
            { concurrency: "unbounded" },
          );

          // Both signals are optional and mutually exclusive per race: whichever fires first
          // (if either does) decides how this batch resolves. Racing them against each other
          // first, rather than nesting two `Effect.race` calls against `awaitResults`, keeps
          // the outcome type to one flat union instead of an awkward `let`-reassigned one.
          const interruptOrBackground = interruptSignal?.pipe(
            Effect.as({ type: "interrupt" as const }),
          );
          const backgroundOrInterrupt = backgroundSignal?.pipe(
            Effect.as({ type: "background" as const }),
          );
          const signalEffect =
            interruptOrBackground && backgroundOrInterrupt
              ? Effect.race(interruptOrBackground, backgroundOrInterrupt)
              : (interruptOrBackground ?? backgroundOrInterrupt);

          if (!signalEffect) {
            return yield* awaitResults;
          }

          // `raceFirst`: a failed batch fails now instead of waiting on a signal that may
          // never come.
          const resultsOrSignal = yield* Effect.raceFirst(
            awaitResults.pipe(Effect.map((results) => ({ type: "results" as const, results }))),
            signalEffect,
          );

          if (resultsOrSignal.type === "interrupt") {
            // Settle the UI before waiting on fiber interrupt, so a slow finalizer
            // cannot leave the call showing as running into the next turn.
            if (renderer && displayConfig.showToolExecution) {
              for (let index = 0; index < toolFibers.length; index++) {
                const fiber = toolFibers[index];
                const toolCall = toolCalls[index];
                if (fiber === undefined || toolCall === undefined || toolCall.type !== "function") {
                  continue;
                }
                if (detachedOutcomes.has(index)) {
                  continue;
                }
                const poll = yield* Effect.sync(() => Option.fromUndefinedOr(fiber.pollUnsafe()));
                if (
                  Option.isNone(poll) ||
                  (Option.isSome(poll) && Exit.hasInterrupts(poll.value))
                ) {
                  yield* renderer.handleEvent({
                    type: "tool_execution_complete",
                    toolCallId: toolCall.id,
                    toolName: toolCall.function.name,
                    result: "Interrupted by user",
                    durationMs: 0,
                    success: false,
                    error: "Interrupted by user",
                  });
                }
              }
            }
            yield* logger.debug("Interrupting the batch; auto-detached calls keep running", {
              agentId,
              conversationId,
              keptRunning: detachedOutcomes.size,
            });
            yield* interruptAttached(toolFibers);
            return yield* Effect.fail(
              new GenerationInterruptedError({ reason: "Tool execution interrupted by user" }),
            );
          }

          if (resultsOrSignal.type === "background") {
            return yield* detachInFlightToolCalls(
              toolFibers,
              toolCalls,
              renderer,
              displayConfig,
              onDetachedToolComplete,
              detachedOutcomes,
              detachedCallIds,
              context.autoDetach?.tracker ?? processDetachedCalls,
              logger,
              presentationService,
              agentId,
              conversationId,
            );
          }

          return resultsOrSignal.results;
        });

      /**
       * Tool calls run as daemon fibers so a call detached into the background (Ctrl+B)
       * outlives this batch; a plain `Effect.forkChild` child is interrupted as soon as its
       * parent scope closes. Being daemons, they are not interrupted with the run on their
       * own, so every fiber is interrupted explicitly when this batch is interrupted
       * (`--timeout`, SIGTERM, a run deadline, a parent's race). `Fiber.interrupt` waits for
       * each fiber's finalizers, which is what kills a running shell command's process group.
       * Forking happens with interruption masked so no fiber can start without being tracked.
       */
      const fileSystemContext = yield* Effect.serviceOption(FileSystemContextServiceTag);
      const mutatedPathsByCall = yield* Effect.all(
        toolCalls.map((toolCall) => {
          const parsedArguments = parseToolCallArguments(toolCall);
          if (!parsedArguments.ok) {
            return Effect.succeed<string[]>([]);
          }
          return resolveMutatedPaths(
            toolCall.function.name,
            parsedArguments.args,
            context,
            Option.getOrUndefined(fileSystemContext),
          );
        }),
      );
      const waitsFor = earlierCallsOnSamePaths(mutatedPathsByCall);
      const awaitedByLater = new Set(waitsFor.flat());
      const callFinished = toolCalls.map((_toolCall, index) =>
        awaitedByLater.has(index) ? Deferred.makeUnsafe<void>() : undefined,
      );
      if (awaitedByLater.size > 0) {
        yield* logger.debug("Serializing tool calls that change the same path", {
          agentId,
          conversationId,
          orderedCalls: waitsFor.filter((earlier) => earlier.length > 0).length,
        });
      }
      const afterEarlierCallsOnItsPaths = <Value, Failure, Requirements>(
        index: number,
        call: Effect.Effect<Value, Failure, Requirements>,
      ): Effect.Effect<Value, Failure, Requirements> => {
        const earlier = waitsFor[index] ?? [];
        const finished = callFinished[index];
        if (earlier.length === 0 && finished === undefined) {
          return call;
        }
        const waitForEarlier = Effect.forEach(
          earlier,
          (earlierIndex) => {
            const earlierFinished = callFinished[earlierIndex];
            return earlierFinished === undefined ? Effect.void : Deferred.await(earlierFinished);
          },
          { discard: true },
        );
        return waitForEarlier.pipe(
          Effect.andThen(call),
          Effect.ensuring(
            finished === undefined ? Effect.void : Deferred.succeed(finished, undefined),
          ),
        );
      };

      return yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          const toolFibers = yield* Effect.all(
            toolCalls.map((toolCall, index) =>
              Effect.forkDetach(
                Effect.interruptible(
                  // Tapped once here rather than at each of the several places a call can
                  // finish, so a new return path cannot quietly stop reporting.
                  afterEarlierCallsOnItsPaths(
                    index,
                    ToolExecutor.executeToolCall(
                      toolCall,
                      context,
                      displayConfig,
                      renderer,
                      runMetrics,
                      agentId,
                      conversationId,
                      approvalSet,
                      false,
                      preclassifiedRisk,
                      ledger,
                      slowCommandStarted[index] === undefined
                        ? undefined
                        : () => {
                            const started = slowCommandStarted[index];
                            if (started !== undefined) {
                              Effect.runSync(Deferred.succeed(started, undefined));
                            }
                          },
                      () => detachedCallIds.has(toolCall.id),
                    ).pipe(
                      Effect.tap((outcome) =>
                        Effect.sync(() => {
                          ledger?.markFinished(outcome);
                          const returned = toolResultForProgress(outcome.result);
                          context.onToolEvent?.({
                            kind: "tool-finished",
                            toolName: outcome.name,
                            toolCallId: outcome.toolCallId,
                            ok: outcome.success,
                            ...(returned !== undefined
                              ? {
                                  result: returned.text,
                                  ...(returned.truncated ? { resultTruncated: true } : {}),
                                }
                              : {}),
                          });
                        }),
                      ),
                    ),
                  ),
                ),
              ),
            ),
            { concurrency: MAX_CONCURRENT_TOOLS },
          );

          return yield* restore(settleToolBatch(toolFibers)).pipe(
            Effect.onInterrupt(() => interruptAttached(toolFibers)),
          );
        }),
      );
    });
  }
}

/** One executed tool call as the agent loop receives it. */
export interface ToolCallOutcome {
  readonly toolCallId: string;
  readonly result: unknown;
  readonly success: boolean;
  readonly name: string;
  /** Carried from the tool's own result so the loop never re-derives it by tool name. */
  readonly memoryExposures?: readonly MemoryExposure[];
  /** Carried from the tool's own result; the loop frames the result it appends. */
  readonly untrusted?: UntrustedProvenance;
  /** Carried from the tool's own result: the turn's tool use ends here. */
  readonly concludesTurn?: boolean;
  /** Carried from the tool's own result; the loop records it on the message it appends. */
  readonly unlockedToolNames?: readonly string[];
}

/**
 * Detach every tool call still in flight so it keeps running to completion as a daemon
 * fiber (outliving this tool phase, and this turn) instead of being interrupted, and
 * return a "running in the background" placeholder for each right away so the loop can
 * continue. A call that already finished naturally in the small window before this fired
 * is reported with its real result instead of a placeholder, and a call the threshold
 * already moved keeps the placeholder it was given.
 *
 * `onDetachedToolComplete` fires later, once, per detached call, with a plain-text
 * summary: there is no live turn to splice a proper tool-result message into by then,
 * so the caller decides how that summary reaches the model.
 */
function detachInFlightToolCalls(
  toolFibers: ReadonlyArray<Fiber.Fiber<ToolCallOutcome, Error>>,
  toolCalls: readonly ToolCall[],
  renderer: StreamingRenderer | null,
  displayConfig: DisplayConfig,
  onDetachedToolComplete: ((result: DetachedToolResult) => void) | undefined,
  alreadyDetached: Map<number, ToolCallOutcome>,
  detachedCallIds: Set<string>,
  tracker: DetachedCallTracker,
  logger: LoggerService,
  presentationService: PresentationService,
  agentId: string,
  conversationId: string,
): Effect.Effect<ToolCallOutcome[], never> {
  return Effect.gen(function* () {
    const outcomes: ToolCallOutcome[] = [];

    for (let index = 0; index < toolFibers.length; index++) {
      const fiber = toolFibers[index];
      const toolCall = toolCalls[index];
      if (fiber === undefined || toolCall === undefined) {
        continue;
      }

      const movedAlready = alreadyDetached.get(index);
      if (movedAlready !== undefined) {
        outcomes.push(movedAlready);
        continue;
      }

      const poll = yield* Effect.sync(() => Option.fromUndefinedOr(fiber.pollUnsafe()));
      if (Option.isSome(poll) && Exit.isSuccess(poll.value)) {
        // Already finished naturally in the gap between the signal firing and this
        // running — its real result, not a placeholder.
        outcomes.push(poll.value.value);
        continue;
      }

      outcomes.push(
        yield* detachToolCall({
          fiber,
          toolCall,
          renderer,
          displayConfig,
          onDetachedToolComplete,
          tracker,
          origin: "user",
          onOwned: (outcome) => {
            detachedCallIds.add(toolCall.id);
            alreadyDetached.set(index, outcome);
          },
          logger,
          presentationService,
          agentId,
          conversationId,
        }),
      );
    }

    return outcomes;
  });
}

interface DetachToolCallInput {
  readonly fiber: Fiber.Fiber<ToolCallOutcome, Error>;
  readonly toolCall: ToolCall;
  readonly renderer: StreamingRenderer | null;
  readonly displayConfig: DisplayConfig;
  readonly onDetachedToolComplete: ((result: DetachedToolResult) => void) | undefined;
  readonly tracker: DetachedCallTracker;
  readonly origin: DetachOrigin;
  /** Records the ownership transfer before interruption can resume. */
  readonly onOwned?: (outcome: ToolCallOutcome) => void;
  /** The foreground time that passed before an automatic detach. */
  readonly thresholdMs?: number;
  readonly logger: LoggerService;
  readonly presentationService: PresentationService;
  readonly agentId: string;
  readonly conversationId: string;
}

/**
 * Move one running call to the background: show it as backgrounded, record it, and start the
 * watcher that reports its real outcome once. Returns the placeholder the model reads now.
 */
function detachToolCall(input: DetachToolCallInput): Effect.Effect<ToolCallOutcome, never> {
  return Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { fiber, toolCall, renderer, displayConfig, tracker, origin, logger } = input;
      const settled = fiber.pollUnsafe();
      if (settled !== undefined && Exit.isSuccess(settled)) {
        return settled.value;
      }
      const name = toolCall.type === "function" ? toolCall.function.name : "unknown";
      const parsedArguments = parseToolCallArguments(toolCall);
      const command =
        parsedArguments.ok && typeof parsedArguments.args["command"] === "string"
          ? parsedArguments.args["command"]
          : undefined;
      const description = describeDetachedCall(name, command);

      const outcome: ToolCallOutcome = {
        toolCallId: toolCall.id,
        result:
          origin === "auto"
            ? autoDetachedPlaceholder(command, input.thresholdMs ?? 0)
            : {
                backgrounded: true,
                message:
                  "The user moved this call to the background, where it keeps running. Its result arrives as a message when it finishes. Continue with work that does not need it, or end your turn to wait for it.",
              },
        success: true,
        name,
      };

      const startedAt = Date.now();
      const release = tracker.register({
        toolCallId: toolCall.id,
        toolName: name,
        description,
        origin,
        startedAt,
        stop: Fiber.interrupt(fiber).pipe(Effect.asVoid),
      });

      input.onOwned?.(outcome);
      yield* Effect.forkDetach(
        Fiber.await(fiber).pipe(
          Effect.flatMap((exit) =>
            Effect.gen(function* () {
              release();
              const stopped = Exit.isFailure(exit) && Exit.hasInterrupts(exit);
              const summary = Exit.isSuccess(exit)
                ? summarizeDetachedOutcome(name, exit.value)
                : stopped
                  ? `Background task \`${name}\` (${description}) was stopped before it finished.`
                  : `Background task \`${name}\` failed to finish: ${Cause.pretty(exit.cause)}`;
              yield* logger.info(
                stopped ? "Detached tool call was cancelled" : "Detached tool call finished",
                {
                  agentId: input.agentId,
                  conversationId: input.conversationId,
                  toolCallId: toolCall.id,
                  toolName: name,
                  ranMs: Date.now() - startedAt,
                  ...(Exit.isSuccess(exit) ? { success: exit.value.success } : {}),
                },
              );
              input.onDetachedToolComplete?.({ toolName: name, summary });
            }),
          ),
        ),
      );

      yield* restore(
        Effect.gen(function* () {
          if (renderer && displayConfig.showToolExecution) {
            yield* renderer.handleEvent({
              type: "tool_execution_complete",
              toolCallId: toolCall.id,
              toolName: name,
              result: "Running in the background",
              durationMs: 0,
              success: true,
              summary:
                origin === "auto"
                  ? `→ moved to the background after ${formatDuration(input.thresholdMs ?? 0)}; its result arrives when it finishes`
                  : "→ backgrounded",
              backgrounded: true,
            });
          }
          yield* logger.info("Tool call detached to the background", {
            agentId: input.agentId,
            conversationId: input.conversationId,
            toolCallId: toolCall.id,
            toolName: name,
            origin,
            runningDetached: tracker.running().length,
          });
          // The call no longer holds the batch, so the next queued approval prompt may open now
          // rather than after the detached command's real completion.
          yield* input.presentationService.signalToolExecutionStarted();
        }),
      );
      return outcome;
    }),
  );
}

/** Long command lines are cut so a one-line description stays one line. */
const DETACHED_DESCRIPTION_MAX_CHARS = 200;

function describeDetachedCall(toolName: string, command: string | undefined): string {
  if (command === undefined) {
    return toolName;
  }
  return command.length > DETACHED_DESCRIPTION_MAX_CHARS
    ? `${command.slice(0, DETACHED_DESCRIPTION_MAX_CHARS)}…`
    : command;
}

/**
 * What the model reads when a slow foreground command is moved to the background: where the
 * result will appear, what it may do until then, and that the same run is the one to wait for.
 */
function autoDetachedPlaceholder(
  command: string | undefined,
  thresholdMs: number,
): Record<string, unknown> {
  return {
    backgrounded: true,
    ...(command !== undefined ? { command: describeDetachedCall("execute_command", command) } : {}),
    message: `This command is still running in the background after ${formatDuration(thresholdMs)} in the foreground. When it finishes, a message in this conversation reports its exit code, whether it timed out, and the end of its output. Meanwhile, continue with work that does not need it, or tell the user you are waiting on it and end your turn. That message is the result of this same run, so wait for it. It stops at the command's time limit, which is reported as a timeout.`,
  };
}

/**
 * The note a command that crossed the threshold carries when the concurrency limit kept it in
 * the foreground: the result is real, and the model learns why it was not backgrounded.
 */
function withBackgroundLimitNote(
  outcome: ToolCallOutcome,
  runningDetached: number,
  policy: AutoDetachPolicy,
): ToolCallOutcome {
  if (typeof outcome.result !== "object" || outcome.result === null) {
    return outcome;
  }
  return {
    ...outcome,
    result: {
      ...outcome.result,
      backgroundNote: `This command ran past ${formatDuration(policy.thresholdMs)} and stayed in the foreground because ${String(runningDetached)} commands are already running in the background (the limit is ${String(policy.maxConcurrent)}). Wait for those results before starting another long command, or ask the user.`,
    },
  };
}

/**
 * Plain-text summary of a detached tool call's real outcome, for `onDetachedToolComplete`.
 * `toolName` is the name the model called: after an approval the outcome carries the
 * internal `execute_*` counterpart, which the model never saw.
 */
function summarizeDetachedOutcome(toolName: string, outcome: ToolCallOutcome): string {
  const shellSummary = toolName === "execute_command" ? summarizeShellOutcome(outcome) : undefined;
  if (shellSummary !== undefined) {
    return shellSummary;
  }
  const body = typeof outcome.result === "string" ? outcome.result : JSON.stringify(outcome.result);
  const truncated = body.length > 800 ? `${body.slice(0, 800)}…` : body;
  const shown =
    outcome.untrusted === undefined ? truncated : frameUntrusted(truncated, outcome.untrusted);
  return `Background task \`${toolName}\` ${outcome.success ? "finished" : "failed"}: ${shown}`;
}

function tailOf(text: string): string {
  return text.length > DETACHED_OUTPUT_TAIL_CHARS
    ? `…${text.slice(text.length - DETACHED_OUTPUT_TAIL_CHARS)}`
    : text;
}

/**
 * The host's own guidance after write confinement denied a write, so a detached sandboxed
 * command carries the same escalation path as the foreground result. Undefined when the
 * command was not denied.
 */
function confinementGuidanceOf(confinement: unknown): string | undefined {
  if (typeof confinement !== "object" || confinement === null) {
    return undefined;
  }
  const { deniedPath, guidance } = confinement as Record<string, unknown>;
  return typeof deniedPath === "string" && typeof guidance === "string" ? guidance : undefined;
}

/**
 * A finished background shell command: the command, its exit code, whether it hit its time
 * limit, and the tail of each output stream. Undefined when the outcome is not a shell result
 * (a call that failed before running), which the generic summary reports.
 */
function summarizeShellOutcome(outcome: ToolCallOutcome): string | undefined {
  const result = outcome.result;
  if (typeof result !== "object" || result === null || !("exitCode" in result)) {
    return undefined;
  }
  const { command, exitCode, stdout, stderr, timedOut, confinement } = result as Record<
    string,
    unknown
  >;
  if (typeof exitCode !== "number") {
    return undefined;
  }
  const didTimeOut = timedOut === true;
  const shownCommand = describeDetachedCall(
    "execute_command",
    typeof command === "string" ? command : undefined,
  );
  const sections = [
    `Background task \`execute_command\` finished: \`${shownCommand}\` exited with code ${String(exitCode)}${didTimeOut ? ", after hitting its time limit and being stopped" : ""}.`,
  ];
  const output = [
    typeof stdout === "string" && stdout.length > 0 ? `stdout (end):\n${tailOf(stdout)}` : "",
    typeof stderr === "string" && stderr.length > 0 ? `stderr (end):\n${tailOf(stderr)}` : "",
  ].filter((section) => section.length > 0);
  if (output.length === 0) {
    sections.push("It printed no output.");
  } else {
    const body = output.join("\n\n");
    sections.push(outcome.untrusted === undefined ? body : frameUntrusted(body, outcome.untrusted));
  }
  const confinementGuidance = confinementGuidanceOf(confinement);
  if (confinementGuidance !== undefined) {
    sections.push(confinementGuidance);
  }
  return sections.join("\n");
}

/**
 * Check if a command is auto-approved via the per-command allowlist.
 * Only applies to `execute_command` tools; returns false for all others.
 * Matching is `isCommandCoveredByAllowlist`: a compound command, or one with
 * substitution, redirection or an environment prefix, never matches.
 */
function isCommandAutoApproved(
  toolName: string,
  executeArgs: Record<string, unknown>,
  allowedCommands: readonly string[] | undefined,
): boolean {
  if (!allowedCommands?.length) {
    return false;
  }
  if (toolName !== "execute_command") {
    return false;
  }
  const command = executeArgs["command"];
  if (typeof command !== "string") {
    return false;
  }
  return isCommandCoveredByAllowlist(command, allowedCommands);
}

/**
 * Check if a tool is auto-approved via the per-tool allowlist.
 * Matches the approval tool name (e.g. "edit_file") against the session list.
 */
function isToolNameAutoApproved(
  toolName: string,
  approvedTools: readonly string[] | undefined,
): boolean {
  if (!approvedTools?.length) {
    return false;
  }
  return approvedTools.includes(toolName);
}

/**
 * What a declined call returns to the model: the person's own words when they gave some, then the
 * tool's app-specific rejection message, then the generic fallback.
 */
function rejectedToolResult(
  userMessage: string | undefined,
  rejectionMessage: string | undefined,
): ToolExecutionResult {
  return {
    success: false,
    result: {
      rejected: true,
      message:
        userMessage?.trim() ||
        rejectionMessage?.trim() ||
        "User rejected the operation. Please acknowledge this and ask if they'd like to try something different.",
    },
    error: "User rejected the operation",
  };
}

/**
 * Whether a tool without an approval half must be put to a person before it runs, because the
 * run is tainted and it is egress. An explicit per-tool allowlist entry still approves it.
 */
function plainToolNeedsTaintApproval(
  name: string,
  args: Record<string, unknown>,
  egress: boolean,
  context: ToolExecutionContext,
): boolean {
  return (
    !isToolNameAutoApproved(name, context.autoApprovedTools) &&
    taintedEgressNeedsApproval({
      toolName: name,
      egress,
      args,
      policy: context.getAutoApprovePolicy?.(),
      taint: context.egressTaint,
      messages: context.conversationMessages,
    })
  );
}
