/**
 * Corrupt-tolerant JSON record files, shared by the small per-conversation
 * stores (session epochs, incognito flags, timezones, daily usage) that both
 * bridges keep under `<dataDir>/<prefix>-<name>.json`.
 *
 * Every one of those stores is "a flat `Record<scopeId, V>` written back on
 * every mutation" — this module is that one file-I/O primitive so each store
 * only has to define its own value shape and merge rule.
 */

import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { bridgeLog, errorFields } from "./bridge-log";

export function recordStorePath(dataDir: string, fileName: string): string {
  return join(dataDir, fileName);
}

/** Reads the store. Returns `{}` when the file is absent, `null` when it exists but won't parse. */
export function readRecordStore<V>(path: string): Record<string, V> | null {
  try {
    if (!existsSync(path)) {
      return {};
    }
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as Record<string, V>;
    }
  } catch {
    // fall through to null
  }
  return null;
}

export function writeRecordStore<V>(path: string, value: Record<string, V>): void {
  try {
    writeFileSync(path, `${JSON.stringify(value, null, 2)}\n`);
  } catch (error) {
    bridgeLog.error("record store write failed", { file: basename(path), ...errorFields(error) });
  }
}

/**
 * Preserve a file that failed to parse as `<path>.corrupt` instead of letting
 * the next write silently overwrite it — used by stores where clobbering the
 * file would also wipe every other conversation's entry, not just the one
 * being written.
 */
export function preserveCorruptFile(path: string): void {
  if (!existsSync(path)) {
    return;
  }
  try {
    renameSync(path, `${path}.corrupt`);
    bridgeLog.warn("corrupt record store preserved", { file: basename(path) });
  } catch (error) {
    bridgeLog.warn("corrupt record store could not be preserved", {
      file: basename(path),
      ...errorFields(error),
    });
  }
}
