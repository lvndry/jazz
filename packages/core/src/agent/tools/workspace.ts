/**
 * `view_scratchpad` and `manage_scratchpad`: read and edit an agent's durable
 * scratch space, presented with the same line-numbered, view-a-range
 * ergonomics as the memory tools. Unlike memory (small, curated notes),
 * the scratchpad is where large working drafts, research dumps, and intermediate
 * artifacts live — reference a scratchpad path from a memory entry once the
 * work is done, rather than duplicating it there.
 *
 * Legacy aliases: `view_workspace` / `manage_workspace`.
 */

import { Effect, FileSystem } from "effect";
import { z } from "zod";
import type { Tool } from "@/core/interfaces/tool-registry";
import type { WorkspaceService, WorkspaceViewOutcome } from "@/core/interfaces/workspace-service";
import { WorkspaceServiceTag } from "@/core/interfaces/workspace-service";
import type { ToolExecutionResult } from "@/core/types/tools";
import { formatByteSize } from "@/core/utils/string";
import { defineTool, makeZodValidator } from "./base-tool";
import { caughtToolFailure, logToolDiagnostic, toolLogFields } from "./tool-diagnostics";

type WorkspaceToolDeps = WorkspaceService | FileSystem.FileSystem;

function joinDisplayPath(base: string, name: string): string {
  return base === "/" ? `/${name}` : `${base}/${name}`;
}

function formatDirectoryOutcome(
  outcome: Extract<WorkspaceViewOutcome, { kind: "directory" }>,
): string {
  const header = `Here're the files and directories up to 2 levels deep in ${outcome.path}, excluding hidden items:`;
  if (outcome.entries.length === 0) {
    return `${header}\n(empty — nothing saved yet)`;
  }
  const lines = outcome.entries.map((entry) =>
    entry.kind === "directory"
      ? joinDisplayPath(outcome.path, entry.name)
      : `${joinDisplayPath(outcome.path, entry.name)}\t(${formatByteSize(entry.sizeBytes)})`,
  );
  return [header, ...lines].join("\n");
}

function formatFileOutcome(outcome: Extract<WorkspaceViewOutcome, { kind: "file" }>): string {
  const lines = outcome.content.length > 0 ? outcome.content.split("\n") : [""];
  const numbered = lines.map((line, index) => {
    const lineNumber = outcome.startLine + index;
    return `${String(lineNumber).padStart(6)}\t${line}`;
  });
  const truncationNote = outcome.truncated
    ? `\n[Content truncated. Re-view with a narrower view_range to see more.]`
    : "";
  return `Here's the content of ${outcome.path} with line numbers:\n${numbered.join("\n")}${truncationNote}`;
}

const viewWorkspaceParameters = z
  .object({
    path: z
      .string()
      .default("")
      .describe('Relative path, e.g. "research/notes.md". Empty or "/" lists the root.'),
    view_range: z
      .tuple([z.number().int(), z.number().int()])
      .optional()
      .describe("[start_line, end_line], 1-based; -1 as end_line reads to the end."),
  })
  .strict();

type ViewWorkspaceArgs = z.infer<typeof viewWorkspaceParameters>;

export function createViewWorkspaceTool(): Tool<WorkspaceToolDeps> {
  return defineTool<WorkspaceToolDeps, ViewWorkspaceArgs>({
    name: "view_scratchpad",
    aliases: ["view_workspace"],
    disclosure: "private",
    description:
      "View your durable scratchpad: drafts, research dumps and intermediate artifacts too " +
      "large or provisional for memory. Call with no path to list everything saved. An empty scratchpad means nothing is saved yet.",
    parameters: viewWorkspaceParameters,
    riskLevel: "read-only",
    hidden: false,
    validate: makeZodValidator(viewWorkspaceParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const workspaceService = yield* WorkspaceServiceTag;
        const outcome = yield* workspaceService.view(context.agentId, args.path, args.view_range);
        yield* logToolDiagnostic("info", "view_scratchpad finished", {
          ...toolLogFields(context),
          outcome: outcome.kind,
          ...(outcome.kind === "directory" ? { entryCount: outcome.entries.length } : {}),
        });

        if (outcome.kind === "not_found" || outcome.kind === "too_large") {
          return {
            success: false,
            result: null,
            error: outcome.message,
          } satisfies ToolExecutionResult;
        }

        const formatted =
          outcome.kind === "directory"
            ? formatDirectoryOutcome(outcome)
            : formatFileOutcome(outcome);

        return {
          success: true,
          result: { formatted, outcome },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("view_scratchpad", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { outcome: WorkspaceViewOutcome };
      if (data.outcome.kind === "directory") {
        return `Listed scratchpad (${data.outcome.entries.length} item(s))`;
      }
      if (data.outcome.kind === "file") {
        return `Read scratchpad file (${data.outcome.totalLines} line(s))`;
      }
      return undefined;
    },
  });
}

const manageWorkspaceParameters = z.discriminatedUnion("command", [
  z.object({
    command: z.literal("create"),
    path: z.string().min(1).describe("Path relative to the scratchpad root."),
    file_text: z.string().describe("Full contents for a new path."),
  }),
  z.object({
    command: z.literal("str_replace"),
    path: z.string().min(1).describe("Path relative to the scratchpad root."),
    old_str: z.string().min(1).describe("Exact unique snippet to replace."),
    new_str: z.string().optional().describe("Replacement text. Omit to delete the snippet."),
  }),
  z.object({
    command: z.literal("insert"),
    path: z.string().min(1).describe("Path relative to the scratchpad root."),
    insert_line: z
      .number()
      .int()
      .nonnegative()
      .describe("Number of lines to insert after; 0 inserts at the start."),
    insert_text: z.string().describe("Text to insert."),
  }),
  z.object({
    command: z.literal("delete"),
    path: z.string().min(1).describe("Path relative to the scratchpad root."),
  }),
  z.object({
    command: z.literal("rename"),
    old_path: z.string().min(1).describe("Current relative path."),
    new_path: z.string().min(1).describe("New relative path."),
  }),
]);

type ManageWorkspaceArgs = z.infer<typeof manageWorkspaceParameters>;

export function createManageWorkspaceTool(): Tool<WorkspaceToolDeps> {
  return defineTool<WorkspaceToolDeps, ManageWorkspaceArgs>({
    name: "manage_scratchpad",
    aliases: ["manage_workspace"],
    disclosure: "private",
    summary: "Store bulky working files: research dumps, scraped data, long in-progress drafts.",
    description:
      "Bulk working files: research dumps, scraped data, long in-progress drafts. " +
      "Never write secrets.",
    parameters: manageWorkspaceParameters,
    // Writes only this agent's own bookkeeping, which nothing outside the run acts on.
    peerGrantRequired: true,
    riskLevel: "read-only",
    hidden: false,
    validate: makeZodValidator(manageWorkspaceParameters),
    handler: (args, context) =>
      Effect.gen(function* () {
        const workspaceService = yield* WorkspaceServiceTag;
        const agentId = context.agentId;

        const outcome = yield* (() => {
          switch (args.command) {
            case "create":
              return workspaceService.create(agentId, args.path, args.file_text);
            case "str_replace":
              return workspaceService.strReplace(agentId, args.path, args.old_str, args.new_str);
            case "insert":
              return workspaceService.insert(
                agentId,
                args.path,
                args.insert_line,
                args.insert_text,
              );
            case "delete":
              return workspaceService.delete(agentId, args.path);
            case "rename":
              return workspaceService.rename(agentId, args.old_path, args.new_path);
          }
        })();
        yield* logToolDiagnostic("info", "manage_scratchpad finished", {
          ...toolLogFields(context),
          command: args.command,
          success: outcome.success,
        });

        return {
          success: outcome.success,
          result: outcome.success ? { message: outcome.message } : null,
          ...(outcome.success ? {} : { error: outcome.message }),
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("manage_scratchpad", context, error))),
    createSummary: (result) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { message: string };
      return data.message;
    },
  });
}
