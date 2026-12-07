/**
 * `spawn_subagent` and `summarize_context`: delegate a self-contained task to
 * a child agent (with its own persona, model, and iteration/depth budget) and
 * compress the current conversation's context, respectively.
 */

import { Cause, Effect, Option } from "effect";
import { z } from "zod";
import {
  DEFAULT_MAX_LIVE_SUBAGENTS,
  DEFAULT_MAX_SUBAGENT_DEPTH,
  DEFAULT_MAX_SUBAGENT_ITERATIONS,
} from "@/core/constants/agent";
import { isZeroCostLocalModel } from "@/core/constants/local-providers";
import { LLMServiceTag } from "@/core/interfaces/llm";
import { LoggerServiceTag } from "@/core/interfaces/logger";
import { PresentationServiceTag } from "@/core/interfaces/presentation";
import type { Tool, ToolRequirements } from "@/core/interfaces/tool-registry";
import type { Agent } from "@/core/types";
import type {
  EgressTaint,
  UntrustedProvenance,
  RemainingRunBudget,
  ToolExecutionContext,
  ToolExecutionResult,
} from "@/core/types/tools";
import { generateConversationId } from "@/core/utils/conversation-id";
import { toError } from "@/core/utils/errors";
import { getModelsDevMetadata } from "@/core/utils/models-dev";
import { DEFAULT_TOOL_RESULT_MAX_CHARS } from "@/core/utils/tool-result-formatter";
import { AgentRunner } from "../agent-runner";
import { resolveEffectiveContextWindow } from "../context/effective-context-window";
import { Summarizer, type RecursiveRunner } from "../context/summarizer";
import type { RunSpendReport } from "../metrics/agent-run-metrics";
import { judgeAnswer } from "../run/answer-outcome";
import { combinedProvenance, fitSubagentResults } from "../subagents/results";
import {
  unknownSubagentNote,
  type SubagentHooks,
  type SubagentSupervisor,
} from "../subagents/supervisor";
import { createSubagentWorkDigest, type SubagentWorkDigest } from "../subagents/work-digest";
import type { AgentResponse } from "../types";
import { defineTool, makeZodValidator } from "./base-tool";
import { childRunAuthority } from "./child-run-authority";
import { errorDiagnostics, logToolDiagnostic, toolLogFields } from "./tool-diagnostics";

// ─── Constants ───────────────────────────────────────────────────────

/** Most minutes one `extend` may add; a parent that needs more extends again. */
const MAX_EXTENSION_MINUTES = 24 * 60;

/**
 * How long a child may work before it writes its answer, when its parent has more time than
 * this left or no time limit at all. Long enough for research and build work that takes hours;
 * the parent extends a child that needs more with `steer_subagent`.
 */
const SUBAGENT_DEFAULT_MAX_DURATION_MS = 12 * 60 * 60 * 1000;

/** Monotonic counter for unique sub-agent IDs within this process */
let subagentCounter = 0;

/**
 * Which limit stopped a sub-agent before its final answer, read from the
 * response's flags. `undefined` when it finished on its own.
 */
function subagentStopReason(
  response: Pick<
    AgentResponse,
    "iterationLimited" | "costCapped" | "tokenCapped" | "durationCapped"
  >,
): string | undefined {
  if (response.iterationLimited === true) {
    return "iteration limit";
  }
  if (response.costCapped === true) {
    return "cost cap";
  }
  if (response.tokenCapped === true) {
    return "token cap";
  }
  if (response.durationCapped === true) {
    return "time budget";
  }
  return undefined;
}

/**
 * The parent's taint as a child run sees it: shared state, plus a record of whether the child
 * itself read external content, so its answer can be delivered as external content too.
 */
function childEgressTaint(parent: EgressTaint): {
  readonly taint: EgressTaint;
  readonly childReadExternal: () => boolean;
} {
  let readExternal = false;
  return {
    taint: {
      isTainted: parent.isTainted,
      sources: parent.sources,
      mark: (source) => {
        readExternal = true;
        parent.mark(source);
      },
    },
    childReadExternal: () => readExternal,
  };
}

/**
 * The child was told it is a one-shot run with nobody to ask, so a bare user turn
 * mid-task reads like a new task. Framing it as guidance on the current one keeps
 * the child working instead of starting over or stopping to answer it.
 */
function frameSteeringMessage(message: string): string {
  return `[MESSAGE FROM THE USER WHILE YOU WORK]\nTake this into account and continue the task:\n\n${message}`;
}

/**
 * The parent agent's words to a running child. Labelled as the parent's so the child neither
 * starts over nor gives them the weight of the user's own instructions.
 */
function frameParentMessage(message: string): string {
  return `[MESSAGE FROM THE PARENT AGENT WHILE YOU WORK]\nTake this into account and continue the task:\n\n${message}`;
}

// ─── Sub-Agent Tool ──────────────────────────────────────────────────

const spawnSubagentSchema = z
  .object({
    task: z
      .string()
      .describe(
        "Self-contained brief: every fact, path, constraint and the exact output shape the child needs.",
      ),
    name: z
      .string()
      .optional()
      .describe("Short role label shown in the sub-agent panel, e.g. 'Curriculum coach'."),
    persona: z
      .enum(["default", "coder", "researcher"])
      .optional()
      .default("default")
      .describe(
        "coder for code and git, researcher for read-only investigation, default otherwise.",
      ),
    model: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "A model id from your own provider: a smaller one for mechanical work, a stronger one for hard analysis. Omit to use yours.",
      ),
    reasoning: z
      .enum(["disable", "minimal", "low", "medium", "high", "xhigh", "max"])
      .optional()
      .describe("Omit to inherit yours. Raise for hard analysis, lower for mechanical work."),
    resultSchema: z
      .record(z.string(), z.unknown())
      .optional()
      .describe(
        "JSON Schema the child's result must validate against; you get its summary plus the structured result.",
      ),
    resultName: z
      .string()
      .min(1)
      .max(120)
      .optional()
      .describe("Label for the structured result in prompts and errors."),
    maxCostUSD: z.number().positive().optional().describe("USD the child may spend."),
    maxOutputTokens: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("Tokens the child may write across its whole run, reasoning included."),
  })
  .strict();

type SpawnSubagentArgs = z.infer<typeof spawnSubagentSchema>;

type StructuredSubagentResult = {
  readonly summary: string;
  readonly structuredResult: unknown;
  readonly child: {
    readonly id: string;
    readonly durationMs: number;
    readonly costUSD?: number;
    readonly costKnown: boolean;
  };
};

type StructuredResultValidation =
  | { readonly ok: true; readonly value: StructuredSubagentResult }
  | { readonly ok: false; readonly errors: readonly string[] };

const MAX_RESULT_SCHEMA_BYTES = 32 * 1024;
const MAX_STRUCTURED_RESULT_BYTES = 128 * 1024;

function describeJsonSchemaError(error: unknown): string {
  return toError(error).message;
}

function validateResultSchema(resultSchema: Record<string, unknown>): readonly string[] {
  const errors: string[] = [];
  const serialized = JSON.stringify(resultSchema);
  if (serialized.length > MAX_RESULT_SCHEMA_BYTES) {
    errors.push(`resultSchema must be at most ${MAX_RESULT_SCHEMA_BYTES} bytes`);
  }
  if (resultSchema["type"] !== "object") {
    errors.push('resultSchema must declare a root type of "object"');
  }
  if ("$ref" in resultSchema) {
    errors.push("resultSchema must not use a root $ref");
  }
  try {
    z.fromJSONSchema(resultSchema);
  } catch (error) {
    errors.push(`resultSchema is not supported: ${describeJsonSchemaError(error)}`);
  }
  return errors;
}

function structuredCompletionInstructions(
  resultSchema: Record<string, unknown>,
  resultName: string | undefined,
): string {
  const label = resultName ?? "structured result";
  return `\n\nSTRUCTURED COMPLETION REQUIRED\nReturn ONLY one valid JSON object, with no markdown fence or surrounding prose:\n{\n  "summary": "A concise plain-text summary for the parent",\n  "result": <${label} matching this JSON Schema>\n}\n\nThe result must validate against this JSON Schema:\n${JSON.stringify(resultSchema)}\n`;
}

function validateStructuredResult(
  content: string,
  resultSchema: Record<string, unknown>,
  child: StructuredSubagentResult["child"],
): StructuredResultValidation {
  if (Buffer.byteLength(content, "utf8") > MAX_STRUCTURED_RESULT_BYTES) {
    return {
      ok: false,
      errors: [`Structured child output must be at most ${MAX_STRUCTURED_RESULT_BYTES} bytes`],
    };
  }

  let envelope: unknown;
  try {
    envelope = JSON.parse(content);
  } catch {
    return {
      ok: false,
      errors: ["Child did not return a valid JSON structured-result envelope"],
    };
  }

  const parsedEnvelope = z
    .object({ summary: z.string().min(1), result: z.unknown() })
    .strict()
    .safeParse(envelope);
  if (!parsedEnvelope.success) {
    return {
      ok: false,
      errors: parsedEnvelope.error.issues.map((issue) => {
        const path = issue.path.join(".");
        return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
      }),
    };
  }

  let resultValidator: z.ZodType;
  try {
    resultValidator = z.fromJSONSchema(resultSchema);
  } catch (error) {
    return {
      ok: false,
      errors: [`resultSchema is not supported: ${describeJsonSchemaError(error)}`],
    };
  }

  const parsedResult = resultValidator.safeParse(parsedEnvelope.data.result);
  if (!parsedResult.success) {
    return {
      ok: false,
      errors: parsedResult.error.issues.map((issue) => {
        const path = issue.path.join("result.");
        return path.length > 0 ? `${path}: ${issue.message}` : issue.message;
      }),
    };
  }

  return {
    ok: true,
    value: {
      summary: parsedEnvelope.data.summary,
      structuredResult: parsedResult.data,
      child,
    },
  };
}

/** The tighter of what the parent has left and what it asked the child to stay within. */
function tighterLimit(parentLeft: number | undefined, requested: number | undefined) {
  if (parentLeft === undefined) {
    return requested;
  }
  return requested === undefined ? parentLeft : Math.min(parentLeft, requested);
}

/**
 * A child is capped like any run, and never beyond what the parent itself has left. Its time
 * limit is `SUBAGENT_DEFAULT_MAX_DURATION_MS`: the parent does not choose it, since a parent's
 * guess at how long work takes cuts children off mid-task. Cost and output tokens are what
 * the parent asked for. Its total-token limit is only what the parent has left: that cap counts
 * every request's whole prompt, so a figure the parent picks runs out after a step or two,
 * which is why the parent caps what the child writes instead. A cost or output limit neither
 * sets is left uncapped.
 */
export function childRunBudget(
  parentRemaining: RemainingRunBudget,
  requested: Pick<SpawnSubagentArgs, "maxCostUSD" | "maxOutputTokens">,
): RemainingRunBudget {
  const maxDurationMs = Math.min(
    parentRemaining.maxDurationMs ?? SUBAGENT_DEFAULT_MAX_DURATION_MS,
    SUBAGENT_DEFAULT_MAX_DURATION_MS,
  );
  const maxCostUSD = tighterLimit(parentRemaining.maxCostUSD, requested.maxCostUSD);
  const maxTokens = parentRemaining.maxTokens;
  const maxOutputTokens = tighterLimit(parentRemaining.maxOutputTokens, requested.maxOutputTokens);
  return {
    maxDurationMs,
    ...(maxCostUSD !== undefined && { maxCostUSD }),
    ...(maxTokens !== undefined && { maxTokens }),
    ...(maxOutputTokens !== undefined && { maxOutputTokens }),
  };
}

/** Rounded down, so the child never plans on time it does not have. */
function describeDurationRoundedDown(durationMs: number): string {
  const minutes = Math.floor(durationMs / 60_000);
  return minutes >= 1
    ? `${String(minutes)} minutes`
    : `${String(Math.floor(durationMs / 1000))} seconds`;
}

/** The child's limits as one line of its brief, or empty when it has none. */
export function describeChildBudget(budget: RemainingRunBudget): string {
  const limits = [
    budget.maxDurationMs !== undefined
      ? describeDurationRoundedDown(budget.maxDurationMs)
      : undefined,
    budget.maxCostUSD !== undefined ? `$${budget.maxCostUSD.toFixed(2)}` : undefined,
    budget.maxTokens !== undefined
      ? `${budget.maxTokens.toLocaleString("en-US")} tokens`
      : undefined,
    budget.maxOutputTokens !== undefined
      ? `${budget.maxOutputTokens.toLocaleString("en-US")} tokens of output`
      : undefined,
  ].filter((limit) => limit !== undefined);
  if (limits.length === 0) {
    return "";
  }
  return `- Your budget for this task is ${limits.join(", ")}. Plan to finish well inside it; when it runs out you are stopped and asked for your answer with what you have.\n`;
}

const BLACKBOARD_BRIEF_RULE =
  "- Sibling sub-agents may be working on the same goal: read_blackboard before work another agent may have done, and post_to_blackboard findings they could use\n";

/** Whether the child can reach the run's blackboard: the board exists and its tools are granted. */
function sharesBlackboard(context: ToolExecutionContext): boolean {
  return (
    context.blackboard !== undefined &&
    (context.effectiveToolNames === undefined ||
      (context.effectiveToolNames.has("read_blackboard") &&
        context.effectiveToolNames.has("post_to_blackboard")))
  );
}

/** What `runSubagent` needs from the handler that validated the spawn. */
interface SubagentRun {
  readonly parentAgent: Agent;
  readonly currentDepth: number;
  /** The limits this child runs under, from `childRunBudget`. */
  readonly budget: RemainingRunBudget;
  readonly subagentLabel: string;
  /** The parent run's handle on this child, for steering and live spend. */
  readonly hooks?: SubagentHooks;
  /** Fed by the child's tool events, so a failure can report what it got done. */
  readonly workDigest: SubagentWorkDigest;
}

/**
 * Run one child to its end and turn its answer into the result `wait_subagents` returns.
 */
function runSubagent(args: SpawnSubagentArgs, context: ToolExecutionContext, run: SubagentRun) {
  const { parentAgent, currentDepth, budget, subagentLabel, hooks, workDigest } = run;
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const presentation = yield* PresentationServiceTag;
    const taskPreview = args.task.length > 80 ? `...${args.task.slice(-77)}` : args.task;
    const startedAt = Date.now();

    const outlivesTurn = context.outlivesTurn === true || context.subagents?.outlivesRuns === true;
    const regionId = yield* presentation.openEphemeralRegion("subagent", subagentLabel, {
      agentRun: {
        task: args.task,
        acceptsMessages: presentation.takeEphemeralRegionMessage !== undefined,
        ...(outlivesTurn ? { outlivesTurn: true } : {}),
        ...(hooks !== undefined ? { cancel: () => void Effect.runFork(hooks.cancel()) } : {}),
      },
    });
    yield* presentation.appendEphemeralRegion(regionId, `Task: ${taskPreview}`);

    // Create an ephemeral sub-agent with the parent's LLM config but a specific persona
    const subAgent: Agent = {
      id: `subagent-${++subagentCounter}-${Date.now()}`,
      name: subagentLabel,
      description: `Ephemeral sub-agent spawned for: ${args.task.substring(0, 100)}`,
      config: {
        ...parentAgent.config,
        persona: args.persona ?? "default",
        llm: {
          ...parentAgent.config.llm,
          ...(args.model !== undefined ? { model: args.model } : {}),
          ...(args.reasoning ? { reasoning: args.reasoning } : {}),
        },
      },
      createdAt: new Date(),
      updatedAt: new Date(),
    };
    const childConversationId = generateConversationId("subagent");
    yield* logger.info("Spawning sub-agent", {
      ...toolLogFields(context),
      parentAgentId: parentAgent.id,
      subagentId: subAgent.id,
      childConversationId,
      persona: args.persona,
      depth: currentDepth + 1,
      taskChars: args.task.length,
      modelOverride: args.model !== undefined,
      structuredResult: args.resultSchema !== undefined,
      background: hooks !== undefined,
    });

    const wrappedTask = `[SUB-AGENT TASK]
You are a sub-agent performing a delegated task for a parent agent. This is a ONE-SHOT task.

Rules:
- Complete the task and produce a answer
- Do NOT ask follow-up questions or wait for user input
- The user or the parent agent may send you guidance while you work; when a message arrives, fold it into the task and keep going
- Do NOT continue searching indefinitely — gather enough information, then synthesise and respond
- If the task is ambiguous, state your assumptions briefly and proceed
- If you cannot complete the task fully, return what you found and explain why
- Stay within the scope of the task — do not take unrequested side actions
- Sub-agents you start stop the moment you answer; call wait_subagents for each one whose result your answer needs
- Be concise; the parent agent needs the output, not background narration
- Your response will be returned directly to the parent agent
${sharesBlackboard(context) ? BLACKBOARD_BRIEF_RULE : ""}${describeChildBudget(budget)}
TASK:
${args.task}${args.resultSchema ? structuredCompletionInstructions(args.resultSchema, args.resultName) : ""}`;

    if (context.emitEvent) {
      yield* context.emitEvent({
        type: "subagent_start",
        task: taskPreview,
        agentName: subagentLabel,
      });
    }

    const childTaint =
      context.egressTaint === undefined ? undefined : childEgressTaint(context.egressTaint);
    const externalProvenance = (): { untrusted?: UntrustedProvenance } =>
      childTaint?.childReadExternal() === true
        ? { untrusted: { kind: "external", source: `sub-agent ${subagentLabel}` } }
        : {};
    let childSpend: RunSpendReport | undefined;
    hooks?.bindTimeLimit(budget.maxDurationMs);
    const response = yield* AgentRunner.runRecursive({
      agent: subAgent,
      userInput: wrappedTask,
      conversationId: childConversationId,
      ...(context.telemetryTraceParent && {
        telemetryParent: {
          ...context.telemetryTraceParent,
          ...(context.toolCallId ? { parentToolCallId: context.toolCallId } : {}),
        },
      }),
      // Each level gets a fresh budget of the same size, so a child's own children are capped
      // identically to this child rather than falling back to the attended default.
      maxIterations: context.maxSubagentIterations ?? DEFAULT_MAX_SUBAGENT_ITERATIONS,
      ...(context.maxSubagentIterations !== undefined
        ? { maxSubagentIterations: context.maxSubagentIterations }
        : {}),
      ...(budget.maxDurationMs !== undefined ? { maxDurationMs: budget.maxDurationMs } : {}),
      ...(hooks !== undefined ? { durationExtension: hooks.durationExtension } : {}),
      ...(budget.maxCostUSD !== undefined ? { maxCostUSD: budget.maxCostUSD } : {}),
      ...(budget.maxTokens !== undefined ? { maxTokens: budget.maxTokens } : {}),
      ...(budget.maxOutputTokens !== undefined ? { maxOutputTokens: budget.maxOutputTokens } : {}),
      // Every way the child ends, a failure included, is paid for by the parent: by the run that
      // started it, or after that run ended, recorded for it.
      onRunSpend: (spend) => {
        childSpend = spend;
        if (hooks !== undefined) {
          hooks.chargeSpend(spend);
          return;
        }
        if (spend.costUSD !== undefined && spend.costUSD > 0) {
          context.recordChildCost?.(spend.costUSD);
        }
        if (spend.costIncomplete) {
          context.recordChildCostUnknown?.();
        }
      },
      ephemeralRegionId: regionId,
      // Only where something can address the child: the user through its panel, or the
      // parent through steer_subagent.
      ...(presentation.takeEphemeralRegionMessage !== undefined || hooks !== undefined
        ? {
            checkQueuedMessage: () => {
              const fromParent = hooks?.takeParentMessage();
              if (fromParent !== undefined) {
                Effect.runSync(
                  presentation.recordEphemeralRegionParentMessage !== undefined
                    ? presentation.recordEphemeralRegionParentMessage(regionId, fromParent)
                    : presentation.appendEphemeralRegion(regionId, `↳ parent: ${fromParent}`),
                );
                return { content: frameParentMessage(fromParent) };
              }
              if (presentation.takeEphemeralRegionMessage === undefined) {
                return undefined;
              }
              const steering = Effect.runSync(presentation.takeEphemeralRegionMessage(regionId));
              return steering === undefined
                ? undefined
                : { content: frameSteeringMessage(steering) };
            },
          }
        : {}),
      ...(hooks !== undefined
        ? {
            beforeStep: () =>
              Effect.gen(function* () {
                const pausing = hooks.pauseRequested();
                if (pausing) {
                  yield* presentation.appendEphemeralRegion(
                    regionId,
                    "⏸ Paused by the parent agent",
                  );
                }
                yield* hooks.beforeStep();
                if (pausing) {
                  yield* presentation.appendEphemeralRegion(regionId, "▶ Resumed");
                }
              }),
            onIterationSpend: hooks.reportSpend,
          }
        : {}),
      onToolEvent: (event) => {
        workDigest.record(event);
        hooks?.onToolEvent(event);
      },
      ...(context.subagents !== undefined
        ? { sharedCostExhausted: context.subagents.costExhausted }
        : {}),
      ...childRunAuthority(context),
      ...(childTaint !== undefined ? { egressTaint: childTaint.taint } : {}),
      ...(context.blackboard !== undefined ? { blackboard: context.blackboard } : {}),
      subagentDepth: currentDepth + 1,
      ...(outlivesTurn ? { outlivesTurn: true } : {}),
      ...(context.offersShellEscape === true ? { offersShellEscape: true } : {}),
      ...(context.timezone !== undefined ? { timezone: context.timezone } : {}),
      ...(context.timezoneSource !== undefined ? { timezoneSource: context.timezoneSource } : {}),
      ...(context.hostIsUserDevice === true ? { hostIsUserDevice: true } : {}),
      ...(context.zoneSettingCommand !== undefined
        ? { zoneSettingCommand: context.zoneSettingCommand }
        : {}),
      ...(context.onAutoApproveCommand
        ? { onAutoApproveCommand: context.onAutoApproveCommand }
        : {}),
      ...(context.onAutoApproveTool ? { onAutoApproveTool: context.onAutoApproveTool } : {}),
    }).pipe(
      Effect.tapError(() =>
        presentation.collapseEphemeralRegion(regionId, subagentLabel, {
          status: "failed",
          durationMs: Date.now() - startedAt,
        }),
      ),
      // Interruption is not a typed error, so tapError never sees it.
      // Without this, any abort that doesn't go through the double-Esc
      // handler leaves the subagent panel stuck live.
      Effect.onInterrupt(() =>
        presentation.collapseEphemeralRegion(regionId, subagentLabel, {
          status: "interrupted",
          durationMs: Date.now() - startedAt,
        }),
      ),
      // Bracket the sub-run for --events consumers, whatever the outcome.
      Effect.ensuring(
        context.emitEvent
          ? Effect.suspend(
              () =>
                context.emitEvent?.({
                  type: "subagent_complete",
                  agentName: subagentLabel,
                  durationMs: Date.now() - startedAt,
                }) ?? Effect.void,
            )
          : Effect.void,
      ),
    );

    const childCostUnknown =
      childSpend?.costIncomplete === true ||
      (response.costUSD === undefined &&
        !isZeroCostLocalModel(subAgent.config.llm.provider, subAgent.config.llm.model));

    let result = response.content;
    const stoppedAt = subagentStopReason(response);
    let producedNoAnswer = false;
    if (stoppedAt !== undefined) {
      const parts: string[] = [];
      for (const msg of response.messages ?? []) {
        if (msg.role === "assistant" && typeof msg.content === "string" && msg.content.trim()) {
          parts.push(msg.content.trim());
        }
      }
      result =
        parts.length > 0
          ? `[Sub-agent stopped at its ${stoppedAt} before finishing. Partial results below]\n\n${parts.join("\n\n")}`
          : `[Sub-agent stopped at its ${stoppedAt} before finishing, with no output]`;
    } else {
      const verdict = judgeAnswer(response);
      if (verdict.kind === "failed") {
        producedNoAnswer = true;
        result = `[Sub-agent produced no answer: ${verdict.message}]`;
      }
    }

    const durationMs = Date.now() - startedAt;
    yield* logger.info("Sub-agent run ended", {
      ...toolLogFields(context),
      parentAgentId: parentAgent.id,
      subagentId: subAgent.id,
      childConversationId,
      durationMs,
      ...(stoppedAt !== undefined ? { stoppedAt } : {}),
      producedNoAnswer,
      ...(response.costUSD !== undefined ? { costUSD: response.costUSD } : {}),
      costKnown: !childCostUnknown,
    });
    yield* presentation.collapseEphemeralRegion(regionId, subagentLabel, {
      status: "completed",
      durationMs,
      ...(response.costUSD !== undefined ? { costUSD: response.costUSD } : {}),
      ...(response.usage
        ? { totalTokens: response.usage.promptTokens + response.usage.completionTokens }
        : {}),
    });

    const fullResult = result?.trim() || "No output";

    if (args.resultSchema) {
      const structured = validateStructuredResult(fullResult, args.resultSchema, {
        id: subAgent.id,
        durationMs,
        ...(response.costUSD !== undefined ? { costUSD: response.costUSD } : {}),
        costKnown: !childCostUnknown,
      });
      if (!structured.ok) {
        yield* logger.warn("Sub-agent structured result failed validation", {
          parentAgentId: parentAgent.id,
          subagentId: subAgent.id,
          errorCount: structured.errors.length,
        });
        if (context.emitEvent) {
          yield* context.emitEvent({
            type: "subagent_result",
            subagentId: subAgent.id,
            agentName: subagentLabel,
            durationMs,
            ...(response.costUSD !== undefined ? { costUSD: response.costUSD } : {}),
            costKnown: !childCostUnknown,
            structuredResult: {
              requested: true,
              valid: false,
              ...(args.resultName ? { resultName: args.resultName } : {}),
              errorCount: structured.errors.length,
            },
          });
        }
        return {
          success: false,
          result: { rawSummary: fullResult, validationErrors: structured.errors },
          error: `Sub-agent structured result failed validation: ${structured.errors.join("; ")}`,
          ...externalProvenance(),
        };
      }

      if (context.emitEvent) {
        yield* context.emitEvent({
          type: "subagent_result",
          subagentId: subAgent.id,
          agentName: subagentLabel,
          durationMs,
          ...(response.costUSD !== undefined ? { costUSD: response.costUSD } : {}),
          costKnown: !childCostUnknown,
          structuredResult: {
            requested: true,
            valid: true,
            ...(args.resultName ? { resultName: args.resultName } : {}),
          },
        });
      }

      yield* logger.info("Sub-agent returned a validated structured result", {
        parentAgentId: parentAgent.id,
        subagentId: subAgent.id,
        durationMs,
      });
      return { success: true, result: structured.value, ...externalProvenance() };
    }

    yield* logger.info("Sub-agent completed", {
      ...toolLogFields(context),
      parentAgentId: parentAgent.id,
      subagentId: subAgent.id,
      persona: args.persona,
      responseLength: (result || "").length,
      durationMs,
    });

    return {
      success: true,
      result: result || "Sub-agent completed but returned no content.",
      ...externalProvenance(),
    };
  });
}

/** Where each input goes in a `map_subagents` brief. */
const INPUT_PLACEHOLDER = "{{input}}";

/**
 * Most sub-agents running or queued at once after a `map_subagents` call, and so the most inputs
 * one call takes. Queued children hold their briefs and run context until they start, so this
 * bounds what repeated maps can pile up, as well as the agentIds a call lists and the answers
 * `wait_subagents` returns.
 */
const MAX_MAPPED_INPUTS = 100;

const mapSubagentsSchema = spawnSubagentSchema
  .extend({
    task: z
      .string()
      .describe(
        `Brief every child gets: every fact, path, constraint and the exact output shape. ${INPUT_PLACEHOLDER} marks where each child's input goes.`,
      ),
    inputs: z
      .array(z.string().min(1))
      .min(1)
      .max(MAX_MAPPED_INPUTS)
      .describe("One child per input, in this order."),
    name: z
      .string()
      .optional()
      .describe("Role label; children are shown as '<name> 1', '<name> 2', and so on."),
  })
  .strict();

type MapSubagentsArgs = z.infer<typeof mapSubagentsSchema>;

/** One child's brief: the input in place of every placeholder, or after the brief when it has none. */
export function briefForInput(task: string, input: string): string {
  return task.includes(INPUT_PLACEHOLDER)
    ? task.replaceAll(INPUT_PLACEHOLDER, input)
    : `${task}\n\nInput:\n${input}`;
}

type DelegationCheck =
  | {
      readonly ok: true;
      readonly parentAgent: Agent;
      readonly currentDepth: number;
      readonly supervisor: SubagentSupervisor;
    }
  | { readonly ok: false; readonly refusal: ToolExecutionResult };

/** What every delegation passes before a child is registered; a refusal says what to do instead. */
function prepareDelegation(
  args: Pick<SpawnSubagentArgs, "resultSchema" | "model">,
  context: ToolExecutionContext,
) {
  return Effect.gen(function* () {
    const logger = yield* LoggerServiceTag;
    const refuse = (error: string): DelegationCheck => ({
      ok: false,
      refusal: { success: false, result: null, error },
    });
    const parentAgent = context.parentAgent;
    if (!parentAgent) {
      return refuse(
        "Sub-agent tool requires parent agent context. This is a bug — please report it.",
      );
    }

    // Refuse rather than silently running the child at the wrong depth: a
    // parent told its delegation was declined can do the work itself.
    const currentDepth = context.subagentDepth ?? 0;
    const maxDepth = context.maxSubagentDepth ?? DEFAULT_MAX_SUBAGENT_DEPTH;
    if (currentDepth >= maxDepth) {
      yield* logger.info("Sub-agent spawn refused at depth limit", {
        parentAgentId: parentAgent.id,
        currentDepth,
        maxDepth,
      });
      return refuse(
        `Sub-agent nesting limit reached (depth ${currentDepth} of ${maxDepth}). ` +
          `Do this task yourself instead of delegating it further.`,
      );
    }

    if (args.resultSchema) {
      const schemaErrors = validateResultSchema(args.resultSchema);
      if (schemaErrors.length > 0) {
        return refuse(`Invalid resultSchema: ${schemaErrors.join("; ")}`);
      }
    }

    const exhausted = exhaustedBudget(context.remainingRunBudget?.() ?? {});
    if (exhausted !== undefined) {
      return refuse(
        `No ${exhausted} is left in this run's budget to delegate. Finish with what you have.`,
      );
    }

    const supervisor = context.subagents;
    if (supervisor === undefined) {
      return refuse("Sub-agents are not available in this run. Do this task yourself.");
    }

    if (args.model !== undefined && args.model !== parentAgent.config.llm.model) {
      const modelProblem = yield* checkChildModel(parentAgent, args.model);
      if (modelProblem !== undefined) {
        return refuse(modelProblem);
      }
    }
    return { ok: true, parentAgent, currentDepth, supervisor } satisfies DelegationCheck;
  });
}

/** Most model ids a refused `model` lists back, so the refusal stays a short read. */
const MAX_LISTED_MODELS = 40;

/**
 * Why `model` cannot run a child, or undefined when it can: a child stays on its parent's
 * provider, on a model that provider lists and that can call tools.
 */
function checkChildModel(parentAgent: Agent, model: string) {
  return Effect.gen(function* () {
    const llmService = yield* LLMServiceTag;
    const providerName = parentAgent.config.llm.provider;
    const provider = yield* llmService.getProvider(providerName).pipe(Effect.option);
    if (Option.isNone(provider)) {
      return `Could not list ${providerName}'s models. Omit model to use your own.`;
    }
    const usable = provider.value.supportedModels.filter((candidate) => candidate.supportsTools);
    if (usable.some((candidate) => candidate.id === model)) {
      return undefined;
    }
    const listed = usable.slice(0, MAX_LISTED_MODELS).map((candidate) => candidate.id);
    const more = usable.length - listed.length;
    return `${model} is not a ${providerName} model that can call tools. Use one of: ${listed.join(", ")}${more > 0 ? ` (and ${String(more)} more)` : ""}, or omit model.`;
  });
}

/**
 * A registered child's whole run. Its budget is read when it starts, so a child that waited in
 * the queue gets what the parent has left then, not when it was queued.
 */
function childWork(
  args: SpawnSubagentArgs,
  context: ToolExecutionContext,
  run: Omit<SubagentRun, "budget" | "workDigest">,
) {
  const workDigest = createSubagentWorkDigest();
  return Effect.suspend((): Effect.Effect<ToolExecutionResult, Error, ToolRequirements> => {
    const remainingBudget = context.remainingRunBudget?.() ?? {};
    const exhausted = exhaustedBudget(remainingBudget);
    if (exhausted !== undefined) {
      return logToolDiagnostic("info", "Sub-agent not started", {
        ...toolLogFields(context),
        reason: "run_budget_exhausted",
        exhaustedBudget: exhausted,
      }).pipe(
        Effect.as<ToolExecutionResult>({
          success: false,
          result: null,
          error: `No ${exhausted} was left in the run's budget when this sub-agent's turn to start came.`,
        }),
      );
    }
    return runSubagent(args, context, {
      ...run,
      budget: childRunBudget(remainingBudget, args),
      workDigest,
    });
  }).pipe(
    Effect.catchCause((cause) => {
      const interrupted = Cause.hasInterruptsOnly(cause);
      return logToolDiagnostic(interrupted ? "info" : "warn", "Sub-agent run failed", {
        ...toolLogFields(context),
        interrupted,
        ...(interrupted ? {} : errorDiagnostics(Cause.squash(cause))),
      }).pipe(
        Effect.as<ToolExecutionResult>({
          success: false,
          result: null,
          error: interrupted
            ? "The sub-agent was stopped."
            : `${toError(Cause.squash(cause)).message}\n${workDigest.describe()}`,
        }),
      );
    }),
  );
}

// ─── Background Sub-Agent Tools ──────────────────────────────────────

const listSubagentsSchema = z.object({});

const waitSubagentsSchema = z
  .object({
    ids: z
      .array(z.string())
      .optional()
      .describe("agentIds to wait for; omit for every sub-agent you started."),
    until: z
      .enum(["any", "all"])
      .optional()
      .describe(
        "all (default) returns once none is still running; any once one finishes or needs you.",
      ),
  })
  .strict();

const steerSubagentSchema = z.object({
  id: z.string().describe("The agentId spawn_subagent or map_subagents returned."),
  action: z
    .enum(["message", "pause", "resume", "cancel", "extend"])
    .describe(
      "message adds guidance; pause holds it before its next model call; resume releases it; cancel stops it; extend adds minutes to its time limit.",
    ),
  message: z.string().optional().describe("The guidance, for action message."),
  minutes: z
    .number()
    .positive()
    .max(MAX_EXTENSION_MINUTES)
    .optional()
    .describe("Minutes to add, for action extend."),
});

type WaitSubagentsArgs = z.infer<typeof waitSubagentsSchema>;
type SteerSubagentArgs = z.infer<typeof steerSubagentSchema>;

const NO_SUPERVISOR_ERROR = "Sub-agents are not available in this run.";

// ─── Summarize Tool ──────────────────────────────────────────────────

const summarizeContextSchema = z.object({});

/**
 * Creates the sub-agent and summarize tools.
 *
 * These tools allow the agent to:
 * - Delegate specialised tasks to lightweight sub-agents (codebase exploration, deep research, etc.)
 * - Explicitly compact the current context window on demand
 */

export function createSubagentTools(): Tool<ToolRequirements>[] {
  // We cast to Tool<ToolRequirements>[] because the tools' handlers depend on
  // services (ToolRegistry, etc.) that are provided by the agent execution runtime
  // but aren't expressible in the ToolRequirements union due to circular dependency constraints.
  return [
    defineTool({
      name: "spawn_subagent",
      companionTools: [
        "map_subagents",
        "wait_subagents",
        "list_subagents",
        "steer_subagent",
        "post_to_blackboard",
        "read_blackboard",
      ],
      disclosure: "private",
      description: `Delegate a self-contained task to a child agent with a fresh context. Returns an agentId at once while the child works; collect its final answer with wait_subagents, and steer it with steer_subagent. Use it when the work would flood this context, for independent investigations run in parallel (start them all, then wait once), or for a specialist persona. Do small lookups and ordered edits to the same files yourself. The child gets at most your tools, your model unless you name another from your provider, and the cost and output limits you give it, within what you have left. It works for up to 12 hours, or what you have left if that is less; extend it with steer_subagent. Start as many in parallel as the work splits into; a spawn past this run's concurrency or nesting limit returns the limit.`,
      parameters: spawnSubagentSchema,
      hidden: false,
      // Spawning grants nothing: the child holds at most this run's tools under this run's
      // policy (`childRunAuthority`), and every call it makes is gated as if made here.
      peerGrantRequired: true,
      riskLevel: "read-only",
      validate: makeZodValidator(spawnSubagentSchema),
      handler: (args: SpawnSubagentArgs, context) =>
        Effect.gen(function* () {
          const prepared = yield* prepareDelegation(args, context);
          if (!prepared.ok) {
            return prepared.refusal;
          }
          const { parentAgent, currentDepth, supervisor } = prepared;
          const maxLive = context.maxLiveSubagents ?? DEFAULT_MAX_LIVE_SUBAGENTS;
          if (supervisor.liveCount() >= maxLive) {
            return {
              success: false,
              result: null,
              error: `${String(maxLive)} sub-agents are already running. Call wait_subagents or cancel one with steer_subagent before starting another.`,
            };
          }

          const subagentLabel = args.name?.trim() || `Sub-Agent (${args.persona})`;
          const hooks = supervisor.register({ name: subagentLabel });
          yield* supervisor.start(
            hooks.id,
            childWork(args, context, { parentAgent, currentDepth, subagentLabel, hooks }),
          );
          return {
            success: true,
            result: {
              agentId: hooks.id,
              name: subagentLabel,
              status: "running",
              note: supervisor.outlivesRuns
                ? "Started. It keeps working after you answer, and you get a new turn when it finishes. Answer the user now unless you need its result to continue this turn; then call wait_subagents. Steer it with steer_subagent."
                : "Started. Keep working; call wait_subagents to collect its result, and steer_subagent to message, pause, resume or cancel it.",
            },
          };
        }),
      createSummary: (result) => {
        if (!result.success) {
          return `Sub-agent failed: ${result.error}`;
        }
        const content = String(result.result);
        return `Sub-agent returned ${content.length} chars`;
      },
    }),

    defineTool({
      name: "map_subagents",
      companionTools: ["wait_subagents", "list_subagents", "steer_subagent"],
      disclosure: "private",
      description: `Run one brief over a list of inputs: one child per input, each with a fresh context and the same persona, model, limits and resultSchema. Write ${INPUT_PLACEHOLDER} in task where each input goes. Returns every agentId at once, in input order; children past this run's concurrency limit queue and start as earlier ones finish. Collect every answer with one wait_subagents call.`,
      parameters: mapSubagentsSchema,
      hidden: false,
      peerGrantRequired: true,
      riskLevel: "read-only",
      validate: makeZodValidator(mapSubagentsSchema),
      handler: (args: MapSubagentsArgs, context) =>
        Effect.gen(function* () {
          const prepared = yield* prepareDelegation(args, context);
          if (!prepared.ok) {
            return prepared.refusal;
          }
          const { parentAgent, currentDepth, supervisor } = prepared;
          const maxLive = context.maxLiveSubagents ?? DEFAULT_MAX_LIVE_SUBAGENTS;
          const { inputs, ...shared } = args;
          const room = Math.max(MAX_MAPPED_INPUTS, maxLive) - supervisor.liveCount();
          if (inputs.length > room) {
            return {
              success: false,
              result: null,
              error: `${String(supervisor.liveCount())} sub-agents are already running or queued, leaving room for ${String(Math.max(0, room))} more. Call wait_subagents, or map fewer inputs.`,
            };
          }
          const label = args.name?.trim() || `Sub-Agent (${args.persona})`;
          const agentIds: string[] = [];
          for (const [index, input] of inputs.entries()) {
            const subagentLabel = `${label} ${String(index + 1)}`;
            const hooks = supervisor.register({ name: subagentLabel });
            yield* supervisor.startOrQueue(
              hooks.id,
              childWork(
                { ...shared, task: briefForInput(args.task, input), name: subagentLabel },
                context,
                { parentAgent, currentDepth, subagentLabel, hooks },
              ),
              maxLive,
            );
            agentIds.push(hooks.id);
          }
          const queuedIds = new Set(
            supervisor
              .list()
              .filter((child) => child.status === "queued")
              .map((child) => child.id),
          );
          const queued = agentIds.filter((id) => queuedIds.has(id)).length;
          return {
            success: true,
            result: {
              agentIds,
              running: agentIds.length - queued,
              queued,
              note: supervisor.outlivesRuns
                ? "Started. They keep working after you answer, and you get a new turn as they finish. Call wait_subagents once when you need every answer this turn."
                : "Started. Call wait_subagents once to collect every answer; steer_subagent messages, pauses or cancels one by agentId.",
            },
          };
        }),
      createSummary: (result) =>
        result.success ? "Mapped a brief over sub-agents" : `map_subagents failed: ${result.error}`,
    }),

    defineTool({
      name: "list_subagents",
      disclosure: "private",
      description:
        "Show each sub-agent you started: status (queued, running, paused, waiting-approval, completed, failed, cancelled), what it is doing, what it has spent, and retrieveId once finished. Returns at once. Read answers with wait_subagents.",
      parameters: listSubagentsSchema,
      hidden: false,
      peerGrantRequired: true,
      riskLevel: "read-only",
      validate: makeZodValidator(listSubagentsSchema),
      handler: (_args: Record<string, never>, context) =>
        Effect.sync(() => {
          const supervisor = context.subagents;
          if (supervisor === undefined) {
            return { success: false, result: null, error: NO_SUPERVISOR_ERROR };
          }
          const subagents = supervisor.list();
          const untrusted = combinedProvenance(subagents);
          return {
            success: true,
            result: { subagents },
            ...(untrusted !== undefined ? { untrusted } : {}),
          };
        }),
      createSummary: (result) =>
        result.success ? "Listed sub-agents" : `list_subagents failed: ${result.error}`,
    }),
    defineTool({
      name: "wait_subagents",
      disclosure: "private",
      longRunning: true,
      description:
        "Wait for sub-agents and get their answers in one call: until all (default) returns once none is still running, until any once one finishes or is paused. It waits until they settle, with no time limit of its own; a user message or the run's time budget can end the wait early. Each answer comes once; a long one comes as a preview whose resultNote says how to read the whole answer. Use it instead of checking list_subagents repeatedly.",
      parameters: waitSubagentsSchema,
      hidden: false,
      peerGrantRequired: true,
      riskLevel: "read-only",
      validate: makeZodValidator(waitSubagentsSchema),
      handler: (args: WaitSubagentsArgs, context) =>
        Effect.gen(function* () {
          const supervisor = context.subagents;
          if (supervisor === undefined) {
            return { success: false, result: null, error: NO_SUPERVISOR_ERROR };
          }
          const ids = args.ids ?? [];
          const known = new Set(supervisor.list().map((snapshot) => snapshot.id));
          const unknown = ids.filter((id) => !known.has(id));
          if (unknown.length > 0) {
            return {
              success: false,
              result: null,
              error: `No sub-agent ${unknown.join(", ")} here. ${unknownSubagentNote(supervisor.outlivesRuns)}`,
            };
          }
          const waited = yield* supervisor.wait(
            ids,
            args.until ?? "all",
            context.awaitQueuedMessage?.(),
          );
          const note =
            waited.outcome === "interrupted"
              ? supervisor.outlivesRuns
                ? "The user sent a message, which you read next. The sub-agents still running keep working and you get a turn when they finish."
                : "The user sent a message, which you read next. The sub-agents still running keep working; wait again once you have answered it."
              : undefined;
          const subagents = fitSubagentResults(
            waited.subagents,
            DEFAULT_TOOL_RESULT_MAX_CHARS,
            (fitted) =>
              JSON.stringify({
                subagents: fitted,
                ...(note !== undefined ? { note } : {}),
              }),
          );
          const untrusted = combinedProvenance(subagents);
          return {
            success: true,
            result: { subagents, ...(note !== undefined ? { note } : {}) },
            ...(untrusted !== undefined ? { untrusted } : {}),
          };
        }),
      createSummary: (result) =>
        result.success ? "Waited for sub-agents" : `wait_subagents failed: ${result.error}`,
    }),
    defineTool({
      name: "steer_subagent",
      disclosure: "private",
      description:
        "Steer a running sub-agent by its agentId: message, pause, resume, cancel it, or extend its time limit while it still has time, within the time this run has left. Cancel stops it and its tools now.",
      parameters: steerSubagentSchema,
      hidden: false,
      peerGrantRequired: true,
      riskLevel: "read-only",
      validate: makeZodValidator(steerSubagentSchema),
      handler: (args: SteerSubagentArgs, context) =>
        Effect.gen(function* () {
          const supervisor = context.subagents;
          if (supervisor === undefined) {
            return { success: false, result: null, error: NO_SUPERVISOR_ERROR };
          }
          if (args.action === "extend") {
            if (args.minutes === undefined) {
              return {
                success: false,
                result: null,
                error: "An extend action needs minutes, the time to add.",
              };
            }
            const extended = yield* supervisor.extendTime(
              args.id,
              args.minutes * 60_000,
              context.remainingRunBudget?.().maxDurationMs,
            );
            return extended.ok
              ? {
                  success: true,
                  result: { id: args.id, status: extended.status, note: extended.note },
                }
              : { success: false, result: null, error: extended.error };
          }
          const outcome = yield* supervisor.steer(args.id, args.action, args.message);
          return outcome.ok
            ? { success: true, result: { id: args.id, status: outcome.status, note: outcome.note } }
            : { success: false, result: null, error: outcome.error };
        }),
      createSummary: (result) =>
        result.success ? "Steered sub-agent" : `steer_subagent failed: ${result.error}`,
    }),
    defineTool({
      name: "summarize_context",
      disclosure: "private",
      longRunning: true,
      description:
        "Summarize older messages to free context. Call it only when you need space before the automatic compaction at 80% of the window.",
      parameters: summarizeContextSchema,
      hidden: false,
      riskLevel: "read-only",
      validate: makeZodValidator(summarizeContextSchema),
      handler: (_args, context) =>
        Effect.gen(function* () {
          const logger = yield* LoggerServiceTag;
          const parentAgent = context.parentAgent;
          const conversationMessages = context.conversationMessages;
          const [firstMessage, ...laterMessages] = conversationMessages ?? [];

          if (!parentAgent) {
            yield* logger.error("Context summarization skipped", {
              ...toolLogFields(context),
              reason: "no_parent_agent",
            });
            return {
              success: false,
              result: null,
              error:
                "Summarize tool requires parent agent context. This is a bug — please report it.",
            };
          }

          if (!conversationMessages || firstMessage === undefined) {
            yield* logger.info("Context summarization skipped", {
              ...toolLogFields(context),
              reason: "no_history",
            });
            return {
              success: true,
              result: "No conversation history to summarize.",
            };
          }

          yield* logger.info("Starting context summarization", {
            ...toolLogFields(context),
            messageCount: conversationMessages.length,
            parentAgentId: parentAgent.id,
          });

          // Fetch model's actual context window from models.dev (used for splitting budget)
          const modelMetadata = yield* Effect.tryPromise({
            try: () =>
              getModelsDevMetadata(parentAgent.config.llm.model, parentAgent.config.llm.provider),
            catch: () => new Error("Failed to fetch model metadata"),
          }).pipe(
            Effect.catch(() =>
              logger
                .warn("Model metadata unavailable; sizing the summary from config", {
                  ...toolLogFields(context),
                  provider: parentAgent.config.llm.provider,
                  model: parentAgent.config.llm.model,
                })
                .pipe(Effect.as(undefined)),
            ),
          );

          const contextWindowMaxTokens = resolveEffectiveContextWindow({
            provider: parentAgent.config.llm.provider,
            ...(modelMetadata && { modelMaxTokens: modelMetadata.contextWindow }),
            ...(typeof parentAgent.config.llm.numCtx === "number" && {
              pinnedContextWindow: parentAgent.config.llm.numCtx,
            }),
            ...(typeof parentAgent.config.llm.maxContextTokens === "number" && {
              agentMaxTokens: parentAgent.config.llm.maxContextTokens,
            }),
          }).tokens;

          const runRecursive: RecursiveRunner = (runOpts) =>
            AgentRunner.runRecursive({
              ...runOpts,
              ...(context.recordSideSpend ? { onRunSpend: context.recordSideSpend } : {}),
            });

          // The same path automatic compaction takes, so an earlier summary is merged
          // into the new one rather than dropped, and the result is journaled. Memory
          // extraction runs under this run's own gate, set on the context by the loop:
          // calling the tool instead of waiting for the 80% mark must not decide whether
          // durable facts reach memory. Absent means no.
          const outcome = yield* Summarizer.compact(
            [firstMessage, ...laterMessages],
            parentAgent,
            context.conversationId ?? generateConversationId("summary"),
            runRecursive,
            contextWindowMaxTokens,
            context.allowMemoryExtraction ?? false,
          );

          if (outcome === undefined) {
            yield* logger.info("Context summarization skipped", {
              ...toolLogFields(context),
              reason: "too_little_history",
              messageCount: conversationMessages.length,
            });
            return {
              success: true,
              result:
                "Not enough conversation history to summarize — need at least a few messages beyond the system prompt.",
            };
          }

          // Replace messages in the executor loop via callback
          if (context.compactConversation) {
            context.compactConversation(outcome.messages);
          }

          const tokensSaved = outcome.tokensBefore - outcome.tokensAfter;
          yield* logger.info("Context summarization completed", {
            ...toolLogFields(context),
            originalMessageCount: conversationMessages.length,
            compactedMessageCount: outcome.messages.length,
            tokensSaved,
            appliedToRun: context.compactConversation !== undefined,
          });

          return {
            success: true,
            result: `Context compacted from ${conversationMessages.length} to ${outcome.messages.length} messages (saved ~${tokensSaved} tokens).`,
          };
        }),
      createSummary: (result) => {
        if (!result.success) {
          return `Summarization failed: ${result.error}`;
        }
        const content = String(result.result);
        return `Context summarized (${content.length} chars)`;
      },
    }),
  ] as Tool<ToolRequirements>[];
}

/** The first budget the parent has used up, named for the refusal, or undefined. */
function exhaustedBudget(remaining: RemainingRunBudget): string | undefined {
  if (remaining.maxDurationMs !== undefined && remaining.maxDurationMs <= 0) {
    return "time";
  }
  if (remaining.maxCostUSD !== undefined && remaining.maxCostUSD <= 0) {
    return "money";
  }
  if (remaining.maxTokens !== undefined && remaining.maxTokens <= 0) {
    return "token allowance";
  }
  if (remaining.maxOutputTokens !== undefined && remaining.maxOutputTokens <= 0) {
    return "output token allowance";
  }
  return undefined;
}
