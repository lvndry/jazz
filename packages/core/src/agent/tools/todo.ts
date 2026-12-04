import * as nodeFs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { Effect } from "effect";
import { z } from "zod";
import type { Tool } from "@/core/interfaces/tool-registry";
import type { ToolExecutionResult } from "@/core/types/tools";
import { toError } from "@/core/utils/errors";
import { stateFileMode } from "@/core/utils/private-mode";
import { defineTool, makeZodValidator } from "./base-tool";
import { caughtToolFailure, errorDiagnostics, logToolDiagnostic } from "./tool-diagnostics";

/**
 * Todo item schema — matches the shape persisted to the temp file.
 *
 * Progress and evidence are kept on separate fields on purpose. `status` answers how far
 * along the work is; `verifiedBy` answers whether anyone checked. Folding the second into
 * the first — a `unverified` status sitting between in_progress and completed — reads as a
 * progress state without being one, and every consumer then has to decide for itself
 * whether it counts as finished.
 *
 * `verifiedBy` is the part carried over from work state, which used to keep a rival list
 * of the same work. Its good idea was refusing to let an agent call something done on the
 * strength of having written it.
 */
const TodoItemSchema = z.object({
  content: z.string().describe("What this step is."),
  status: z.enum(["pending", "in_progress", "completed", "cancelled"]).describe("Step status."),
  verifiedBy: z
    .string()
    .optional()
    .describe(
      'Command you ran to confirm the step, e.g. "bun test src/foo.test.ts". Set it only when you actually verified.',
    ),
  priority: z.enum(["high", "medium", "low"]).describe("Step priority.").default("medium"),
});

type TodoItem = z.infer<typeof TodoItemSchema>;

// ---------------------------------------------------------------------------
// Temp-file helpers (Effect-based, async)
// ---------------------------------------------------------------------------

/**
 * Todos belong to a conversation, not to a terminal sitting.
 *
 * They used to be keyed by a per-sitting id that `/new` did not change, so starting a new
 * conversation silently inherited the previous one's list.
 */
export function getTodoFilePath(conversationId: string): string {
  return path.join(os.tmpdir(), `jazz-todos-${conversationId}.json`);
}

function readTodos(conversationId: string): Effect.Effect<TodoItem[], Error> {
  const filePath = getTodoFilePath(conversationId);
  const emptyListBecause = (reason: "read_failed" | "corrupted", error: unknown) =>
    logToolDiagnostic("warn", "Todo list unreadable; starting from an empty list", {
      conversationId,
      reason,
      ...errorDiagnostics(error),
    }).pipe(Effect.as([] as TodoItem[]));
  return Effect.tryPromise({
    try: () => nodeFs.readFile(filePath, "utf-8"),
    catch: (error) => error,
  }).pipe(
    Effect.matchEffect({
      onFailure: (error) =>
        errorDiagnostics(error).errorCode === "ENOENT"
          ? Effect.succeed([] as TodoItem[])
          : emptyListBecause("read_failed", error),
      onSuccess: (raw) =>
        Effect.try({
          try: () => {
            const parsed: unknown = JSON.parse(raw);
            return Array.isArray(parsed) ? (parsed as TodoItem[]) : [];
          },
          catch: (error) => error,
        }).pipe(Effect.catch((error) => emptyListBecause("corrupted", error))),
    }),
  );
}

function writeTodos(conversationId: string, todos: TodoItem[]): Effect.Effect<void, Error> {
  const filePath = getTodoFilePath(conversationId);
  return Effect.tryPromise({
    try: () =>
      nodeFs.writeFile(filePath, JSON.stringify(todos, null, 2), {
        encoding: "utf-8",
        mode: stateFileMode(),
      }),
    catch: (error) => new Error(`Failed to write todo file ${filePath}: ${toError(error).message}`),
  });
}

// ---------------------------------------------------------------------------
// Stat helpers
// ---------------------------------------------------------------------------

function computeStats(todos: TodoItem[]) {
  return {
    totalItems: todos.length,
    pending: todos.filter((todo) => todo.status === "pending").length,
    inProgress: todos.filter((todo) => todo.status === "in_progress").length,
    completed: todos.filter((todo) => todo.status === "completed").length,
    cancelled: todos.filter((todo) => todo.status === "cancelled").length,
  };
}

// ---------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------

/**
 * `manage_todos` — overwrites the entire todo list with the provided array.
 *
 * The LLM sends the full, up-to-date list every time (including status changes).
 * This avoids partial-update ambiguity and keeps the state trivially mergeable.
 */
export function createManageTodosTool(): Tool<never> {
  const parameters = z.object({
    todos: z.array(TodoItemSchema).describe("The complete list, replacing the current one."),
  });

  return defineTool<never, z.infer<typeof parameters>>({
    name: "manage_todos",
    disclosure: "private",
    description:
      "Replace this conversation's todo list, shown as progress in the UI. Use it for work with three or more distinct steps. Send every item each call. Keep exactly one item in_progress and mark it completed as soon as it is done. Record lasting progress with update_work_state.",
    parameters,
    // Writes only this agent's own bookkeeping, which nothing outside the run acts on.
    peerGrantRequired: true,
    riskLevel: "read-only",
    hidden: false,
    validate: makeZodValidator(parameters),
    createSummary: (result: ToolExecutionResult) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as ReturnType<typeof computeStats>;
      return `Todos updated: ${data.completed}/${data.totalItems} done, ${data.inProgress} in progress, ${data.pending} pending`;
    },
    handler: (args, context) =>
      Effect.gen(function* () {
        const { todos } = args;
        const conversationId = context?.conversationId ?? "default";

        const inProgressCount = todos.filter((item) => item.status === "in_progress").length;
        if (inProgressCount > 1) {
          return {
            success: false,
            result: null,
            error: "At most one todo may be in_progress at a time.",
          } satisfies ToolExecutionResult;
        }

        yield* writeTodos(conversationId, todos);

        const stats = computeStats(todos);
        return {
          success: true,
          result: {
            ...stats,
            todos,
            message: `Todo list saved (${stats.totalItems} items: ${stats.completed} done, ${stats.inProgress} in progress, ${stats.pending} pending, ${stats.cancelled} cancelled)`,
          },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("manage_todos", context, error))),
  });
}

/**
 * `list_todos` — reads the current todo list from the temp file.
 */
export function createListTodosTool(): Tool<never> {
  return defineTool({
    name: "list_todos",
    disclosure: "private",
    description: "Read the current todo list.",
    parameters: z.object({}),
    riskLevel: "read-only",
    hidden: false,
    createSummary: (result: ToolExecutionResult) => {
      if (!result.success) {
        return undefined;
      }
      const data = result.result as { totalItems: number };
      return data.totalItems === 0 ? "No todos" : `${data.totalItems} todo(s)`;
    },
    handler: (_args, context) =>
      Effect.gen(function* () {
        const conversationId = context?.conversationId ?? "default";
        const todos = yield* readTodos(conversationId);

        if (todos.length === 0) {
          return {
            success: true,
            result: {
              totalItems: 0,
              todos: [],
              message: "No todos found. Use manage_todos to create a todo list.",
            },
          } satisfies ToolExecutionResult;
        }

        return {
          success: true,
          result: {
            ...computeStats(todos),
            todos,
          },
        } satisfies ToolExecutionResult;
      }).pipe(Effect.catch((error) => caughtToolFailure("list_todos", context, error))),
  });
}
