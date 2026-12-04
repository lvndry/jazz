/**
 * @fileoverview Schedules the offloaded tool-result sweep for a bridge: the bridge's own data
 * directory and every per-conversation sandbox home under it.
 */

import * as path from "node:path";
import {
  scheduleToolResultSweep,
  TOOL_RESULT_SWEEP_INTERVAL_MS,
} from "@jazz/adapters/tool-result-retention";
import { readRetentionDaysFromFile } from "@jazz/adapters/tool-result-retention-policy";
import { bridgeLog } from "./bridge-log";
import { iterateChatSandboxHomes } from "./chat-sandbox";

const sweepLog = bridgeLog.child({ component: "tool-result-sweep" });

export function startToolResultSweep(dataDir: string): void {
  scheduleToolResultSweep({
    jazzHomes: async function* () {
      yield dataDir;
      yield* iterateChatSandboxHomes(dataDir);
    },
    retentionDays: () => readRetentionDaysFromFile(path.join(dataDir, "config.json")),
    repeatEveryMs: TOOL_RESULT_SWEEP_INTERVAL_MS,
    logger: {
      debug: (message, fields) => sweepLog.debug(message, fields),
      warn: (message, fields) => sweepLog.warn(message, fields),
    },
  });
}
