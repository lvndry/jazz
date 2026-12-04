/**
 * Where the daemon's own state lives (`$JAZZ_HOME/daemon-state.json`) and reading it. Writes go
 * through `daemon-state-store.ts` in adapters, under the file's lock; any process may read it,
 * which is how a `jazz run` honors a daily cap the person lifted with `jazz daemon resume`.
 */

import * as nodeFs from "node:fs/promises";
import * as path from "node:path";
import { errorLogFields } from "@/core/utils/errors";
import { getJazzHomeDirectory } from "@/core/utils/paths";
import { processLog } from "@/core/utils/process-log";
import { EMPTY_DAEMON_STATE, parseDaemonState, type DaemonState } from "./attention";

const DAEMON_STATE_FILE = "daemon-state.json";

export function daemonStatePath(home: string = getJazzHomeDirectory()): string {
  return path.join(home, DAEMON_STATE_FILE);
}

/** The stored state, or the empty one for a missing or unreadable file. */
export async function readDaemonStateFile(file: string): Promise<DaemonState> {
  try {
    const parsedState: unknown = JSON.parse(await nodeFs.readFile(file, "utf-8"));
    return parseDaemonState(parsedState);
  } catch (error) {
    const fields = errorLogFields(error);
    if (fields.errorCode !== "ENOENT") {
      processLog("warn", "Daemon state unreadable; using empty state", {
        file: path.basename(file),
        ...fields,
      });
    }
    return EMPTY_DAEMON_STATE;
  }
}
