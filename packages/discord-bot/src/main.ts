/**
 * Script entry point for the Discord bridge.
 *
 * Separate from `bridge.ts` so that module can be imported (by its tests) without starting
 * anything.
 */

import { getLogsDirectory } from "@jazz/adapters/logger";
import { bridgeLog, configureBridgeLog, errorFields } from "@jazz/bot-shared/bridge-log";
import { installCrashHandlers } from "@jazz/core/utils/crash-report";
import { toError } from "@jazz/core/utils/errors";
import { startBridge } from "./bridge";

configureBridgeLog({ bridge: "discord" });
installCrashHandlers({ role: "discord-bot", logsDirectory: getLogsDirectory() });

try {
  startBridge();
} catch (error) {
  bridgeLog.error("bridge failed to start", errorFields(toError(error)));
  process.exit(1);
}
