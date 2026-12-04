/**
 * Chat session lifecycle helpers: initializing the per-conversation working
 * directory, logging messages to disk, and mirroring the working directory
 * back into the UI store.
 */

import { appendFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { getLogsDirectory, logWarning } from "@jazz/adapters/logger";
import {
  FileSystemContextServiceTag,
  type FileSystemContextService,
} from "@jazz/core/interfaces/fs";
import { LoggerServiceTag, type LoggerService } from "@jazz/core/interfaces/logger";
import type { Agent } from "@jazz/core/types";
import type { ChatMessage } from "@jazz/core/types/message";
import { conversationLogGroup } from "@jazz/core/utils/log-group";
import { stateDirectoryMode, stateFileMode } from "@jazz/core/utils/private-mode";
import { Effect, type FileSystem } from "effect";
import { errorTypeOf } from "@/cli/utils/error-type";

/**
 * Initialize a chat session by setting up the file system context.
 */
export function initializeSession(
  agent: Agent,
  conversationId: string,
): Effect.Effect<void, never, FileSystemContextService | LoggerService | FileSystem.FileSystem> {
  return Effect.gen(function* () {
    const agentKey = { agentId: agent.id, conversationId };
    const fileSystemContext = yield* FileSystemContextServiceTag;
    const logger = yield* LoggerServiceTag;
    yield* fileSystemContext.setCwd(agentKey, process.cwd()).pipe(
      Effect.catch((error) =>
        logger.warn("Could not set the conversation's working directory", {
          ...agentKey,
          errorType: errorTypeOf(error),
        }),
      ),
    );
    yield* logger.info("Agent working directory initialized", agentKey);
  });
}

/**
 * Update the working directory in the UI via the provided setter.
 */
export function updateWorkingDirectoryInStore(
  agentId: string,
  conversationId: string | undefined,
  fileSystemContext: FileSystemContextService,
  setWorkingDirectory?: (cwd: string) => void,
): void {
  Effect.gen(function* () {
    const cwd = yield* fileSystemContext.getCwd(
      conversationId ? { agentId, conversationId } : { agentId },
    );
    if (setWorkingDirectory) {
      setWorkingDirectory(cwd);
    }
  }).pipe(Effect.runSync);
}

/**
 * Log a chat message to the session log file.
 */
export function logMessageToSession(
  agentId: string,
  conversationId: string,
  message: ChatMessage,
): Effect.Effect<void, never, never> {
  return Effect.tryPromise({
    try: async () => {
      const logsDir = getLogsDirectory();
      await mkdir(logsDir, { recursive: true, mode: stateDirectoryMode() });
      // The same mapping the LoggerService uses. Deriving the filename a second way here
      // is what split one conversation's transcript lines from its tool and metric lines.
      const logFilePath = path.join(
        logsDir,
        `${conversationLogGroup(agentId, conversationId)}.log`,
      );
      const timestamp = new Date().toISOString();
      const role = message.role.toUpperCase();
      const content = message.content || "";
      const line = `[${timestamp}] [${role}] ${content}\n`;
      await appendFile(logFilePath, line, { encoding: "utf8", mode: stateFileMode() });
    },
    catch: (error) => error,
  }).pipe(
    Effect.catch((error) =>
      Effect.sync(() =>
        logWarning("Could not append a message to the conversation log", {
          agentId,
          conversationId,
          role: message.role,
          errorType: errorTypeOf(error),
        }),
      ),
    ),
  );
}
