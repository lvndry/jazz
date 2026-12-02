import type { ExitNoticeLevel } from "@jazz/core/agent/context/background-memory-passes";
import type { TerminalService } from "@jazz/core/interfaces/terminal";
import { Effect } from "effect";

/**
 * How chat says it is waiting on background learning at exit. A person at a terminal sees it in
 * the transcript; a piped or scripted chat gets it on stderr, so the chat's stdout stays the
 * conversation alone; `--output quiet` says nothing.
 */
export function announceMemoryPassNotice(
  terminal: Pick<TerminalService, "isInteractive" | "info" | "warn">,
  options: { readonly quiet: boolean },
  writeStderr: (line: string) => void = (line) => {
    process.stderr.write(line);
  },
): (notice: string, level: ExitNoticeLevel) => Effect.Effect<void> {
  return (notice, level) => {
    if (options.quiet) {
      return Effect.void;
    }
    if (level === "warning") {
      return terminal.warn(notice);
    }
    if (terminal.isInteractive) {
      return terminal.info(notice);
    }
    return Effect.sync(() => {
      writeStderr(`${notice}\n`);
    });
  };
}
