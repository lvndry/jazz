/**
 * The model's side of a chat that starts a sub-agent and then works on a goal needing it.
 *
 * The sub-agent's answer is held until the goal's first turn has ended, plus a grace period in
 * which a chat that does not wait for sub-agents would run further goal turns.
 */

import { textOf, type ChatRequest, type ScriptedTurn } from "./stub-provider";

export const GOAL_CHAT_PROMPT = "[e2e:goal-chat] start the sub-agent";
const SUBAGENT_TASK = "[e2e:goal-subagent] find the word";
const SUBAGENT_WORD = "e2e-subagent-word";

/** Several times what one scripted goal turn takes, so an extra turn has time to show. */
const EXTRA_TURN_GRACE_MS = 3_000;

export interface GoalScript {
  /** The scripted turn, or undefined for a request that is not part of this scenario. */
  readonly respond: (request: ChatRequest) => Promise<ScriptedTurn | undefined>;
  /** What `list_subagents` returned to each goal turn, in order. */
  readonly listings: () => readonly string[];
}

function toolCall(name: string, args: Record<string, unknown>): ScriptedTurn {
  return { content: "", toolCall: { name, arguments: args } };
}

export function createGoalScript(): GoalScript {
  const listings: string[] = [];
  const firstGoalTurnEnded = Promise.withResolvers<void>();

  const goalTurn = (toolResults: readonly string[]): ScriptedTurn => {
    const [listing, answer] = toolResults;
    if (listing === undefined) {
      return toolCall("list_subagents", {});
    }
    if (toolResults.length === 1) {
      listings.push(listing);
      const subagentId = /sa-\d+/.exec(listing)?.[0];
      return subagentId !== undefined && listing.includes('"completed"')
        ? toolCall("wait_subagents", { ids: [subagentId] })
        : toolCall("report_goal_cycle", {
            status: "continue",
            summary: "The sub-agent is still working.",
            nextAction: "Read its answer.",
            completedStepIds: [],
          });
    }
    if (toolResults.length === 2 && answer?.includes(SUBAGENT_WORD) === true) {
      return toolCall("report_goal_cycle", {
        status: "complete",
        summary: "Read the word.",
        evidence: [{ criterion: 1, quote: SUBAGENT_WORD }],
      });
    }
    firstGoalTurnEnded.resolve();
    return { content: "Goal turn done." };
  };

  return {
    listings: () => listings,
    respond: async (request) => {
      // The memory pass after the chat quotes the conversation, markers included.
      if (!JSON.stringify(request.tools ?? []).includes('"spawn_subagent"')) {
        return undefined;
      }
      const messages = request.messages ?? [];
      /** The last user message carrying `marker`, or -1. */
      const lastWith = (marker: string) =>
        messages
          .map((message) => message.role === "user" && textOf(message.content).includes(marker))
          .lastIndexOf(true);
      const chatStart = lastWith(GOAL_CHAT_PROMPT);
      const goalStart = lastWith("[goal cycle ");
      const resultsSince = (start: number) =>
        messages
          .slice(start + 1)
          .filter((message) => message.role === "tool")
          .map((message) => textOf(message.content));

      if (goalStart !== -1) {
        return goalTurn(resultsSince(goalStart));
      }
      if (chatStart !== -1) {
        return resultsSince(chatStart).length === 0
          ? toolCall("spawn_subagent", {
              name: "Finder",
              persona: "default",
              task: SUBAGENT_TASK,
            })
          : { content: "Started." };
      }
      if (lastWith(SUBAGENT_TASK) !== -1) {
        await firstGoalTurnEnded.promise;
        await Bun.sleep(EXTRA_TURN_GRACE_MS);
        return { content: SUBAGENT_WORD };
      }
      return undefined;
    },
  };
}
