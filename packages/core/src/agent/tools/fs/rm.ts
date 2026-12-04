import { Effect, FileSystem } from "effect";
import { z } from "zod";
import { type FileSystemContextService, FileSystemContextServiceTag } from "@/core/interfaces/fs";
import { pinWriteTargets } from "@/core/sandbox/pinned-writes";
import type { ToolExecutionContext } from "@/core/types";
import { toError } from "@/core/utils/errors";
import {
  defineApprovalTool,
  makeZodValidator,
  type ApprovalToolConfig,
  type ApprovalToolPair,
} from "../base-tool";
import { buildKeyFromContext } from "../context-utils";
import { errorDiagnostics, logToolDiagnostic, toolLogFields } from "../tool-diagnostics";
import { describeFootprint, measureFootprint } from "./footprint";
import { jazzStateApproval } from "./jazz-state-approval";

/** What one approved `rm` call did, as its log line reports it. */
type RmOutcome =
  | "removed"
  | "absent_with_force"
  | "pin_denied"
  | "refused_critical_path"
  | "directory_without_recursive"
  | "target_changed_after_approval"
  | "error_ignored_with_force"
  | "failed";

/**
 * Remove files or directories tool
 * Uses defineApprovalTool to create approval + execution pair.
 */

const rmParameters = z
  .object({
    path: z.string().min(1).describe("File or directory to remove."),
    recursive: z.boolean().optional().describe("Set true to delete a directory."),
    force: z
      .boolean()
      .optional()
      .describe("Report success even when the path is missing or removal fails."),
  })
  .strict();

type RmArgs = z.infer<typeof rmParameters>;
type RmDeps = FileSystem.FileSystem | FileSystemContextService;

/**
 * Create rm tools (approval + execution pair).
 */
export function createRmTools(): ApprovalToolPair<RmDeps> {
  const config: ApprovalToolConfig<RmDeps, RmArgs> = {
    name: "rm",
    disclosure: "public",
    description: "Permanently delete a file or directory (no trash).",
    tags: ["filesystem", "destructive"],
    parameters: rmParameters,
    validate: makeZodValidator(rmParameters),

    approvalMessage: (args: RmArgs, context: ToolExecutionContext) =>
      Effect.gen(function* () {
        const shell = yield* FileSystemContextServiceTag;
        const target = yield* shell.resolvePath(buildKeyFromContext(context), args.path);
        const recurse = args.recursive === true ? " recursively" : "";
        const footprint = yield* measureFootprint(target);
        const impact = footprint === undefined ? undefined : describeFootprint(footprint);
        const message = `About to delete${recurse}: ${target}\n\nThis action may be irreversible.`;
        const approval = jazzStateApproval(message, [target]);
        if (impact === undefined) {
          return approval;
        }
        return typeof approval === "string"
          ? { message: approval, impact }
          : { ...approval, impact };
      }),

    handler: (args: RmArgs, context: ToolExecutionContext) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const shell = yield* FileSystemContextServiceTag;
        const target = yield* shell.resolvePath(buildKeyFromContext(context), args.path);
        const logOutcome = (outcome: RmOutcome, detail: Record<string, unknown> = {}) =>
          logToolDiagnostic("info", "rm finished", {
            ...toolLogFields(context),
            outcome,
            recursive: args.recursive === true,
            force: args.force === true,
            ...detail,
          });
        const pin = yield* pinWriteTargets(context, [target]);
        if (pin.denied !== undefined) {
          yield* logOutcome("pin_denied");
          return pin.denied;
        }

        try {
          // Basic safeguards: do not allow deleting root or home dir directly
          if (target === "/" || target === process.env["HOME"]) {
            yield* logOutcome("refused_critical_path");
            return {
              success: false,
              result: null,
              error: `Refusing to remove critical path: ${target}`,
            };
          }

          const st = yield* fs
            .stat(target)
            .pipe(
              Effect.catch((error) =>
                args.force === true ? Effect.succeed(null) : Effect.fail(error as Error),
              ),
            );

          if (st === null) {
            yield* logOutcome("absent_with_force");
            return { success: true, result: `Removed: ${target}` };
          }

          if (st.type === "Directory" && args.recursive !== true) {
            yield* logOutcome("directory_without_recursive");
            return {
              success: false,
              result: null,
              error: `Path is a directory, use recursive: true`,
            };
          }

          const swapped = yield* pin.recheck();
          if (swapped !== undefined) {
            yield* logOutcome("target_changed_after_approval");
            return swapped;
          }
          yield* fs.remove(pin.paths[0] ?? target, {
            recursive: args.recursive === true,
            force: args.force === true,
          });
          yield* logOutcome("removed", { targetType: st.type });

          return { success: true, result: `Removed: ${target}` };
        } catch (error) {
          yield* logOutcome(args.force ? "error_ignored_with_force" : "failed", {
            ...errorDiagnostics(error),
          });
          if (args.force) {
            return {
              success: true,
              result: `Removal attempted with force; error ignored: ${toError(error).message}`,
            };
          }
          return {
            success: false,
            result: null,
            error: `rm failed: ${toError(error).message}`,
          };
        }
      }),
  };

  return defineApprovalTool<RmDeps, RmArgs>(config);
}
