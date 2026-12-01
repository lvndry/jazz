import type { AgentRunnerOptions } from "../types";

/**
 * An internal run with no panel of its own: compaction's summarizer and the memory pass it
 * starts. Its tool calls, slow-model notices and retries go to the debug log, since the parent's
 * transcript would otherwise fill with housekeeping the person never asked to watch.
 */
export function isBackgroundRun(
  options: Pick<AgentRunnerOptions, "internal" | "ephemeralRegionId">,
): boolean {
  return options.internal === true && options.ephemeralRegionId === undefined;
}
