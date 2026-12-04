/**
 * @fileoverview The bridges' operational log: one JSON object per line on stdout/stderr.
 *
 * Bridges run as long-lived services whose output the service manager captures (journald,
 * `docker logs`, a launchd log file), so a line has to carry everything needed to follow one
 * conversation or one run through `grep`: the bridge, a stable message, and structured fields.
 * debug and info go to stdout, warn and error to stderr. `JAZZ_BOT_LOG_LEVEL` sets the lowest
 * level written (`info` by default).
 *
 * A chat id can be a phone number or an email address (WhatsApp, iMessage, Photon), so lines
 * never carry one. They carry `chatRef(chatId)`: a keyed hash, stable across restarts because
 * the key is kept in the bridge's data directory, and meaningless without that key.
 */

import { createHmac, randomBytes } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export type BridgeLogLevel = "debug" | "info" | "warn" | "error";

export type LogFields = Readonly<Record<string, unknown>>;

export interface BridgeLogger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
  /** A logger that adds `fields` to every line it writes. */
  child(fields: LogFields): BridgeLogger;
  /** A logger whose lines name the conversation by `chatRef(chatId)`. */
  forChat(chatId: string | number): BridgeLogger;
}

const LEVEL_RANK: Readonly<Record<BridgeLogLevel, number>> = {
  debug: 0,
  info: 1,
  warn: 2,
  error: 3,
};

const DEFAULT_LEVEL: BridgeLogLevel = "info";

/** Hex characters of a chat ref: 48 bits, collision-free at any number of chats a bridge holds. */
const CHAT_REF_HEX_LENGTH = 12;

/** Bytes of the chat-ref key, the length of the HMAC-SHA256 block output. */
const CHAT_REF_KEY_BYTES = 32;

/** The key file lives beside the bridge's stores, readable by the bridge alone. */
export const CHAT_REF_KEY_FILE = "chat-ref.key";
const CHAT_REF_KEY_MODE = 0o600;
const DATA_DIRECTORY_MODE = 0o700;

/**
 * Longest error message a line keeps. Platform and process errors are one sentence; anything
 * longer is a dump (a response body, a stack) that buries the line and may echo content.
 */
const MAX_ERROR_CHARS = 300;

/** Bytes of a run id: enough that two runs in one log never share one. */
const RUN_ID_BYTES = 6;

/** A Telegram bot token as it appears inside a Bot API URL. */
const TELEGRAM_TOKEN_PATTERN = /bot\d+:[A-Za-z0-9_-]+/g;

/** An absolute path in single quotes, the way Node's fs errors print the file they failed on. */
const QUOTED_ABSOLUTE_PATH_PATTERN = /'\/[^']*'/g;

interface LogState {
  bridge: string | undefined;
  threshold: number;
  chatRefKey: Buffer;
  write: (level: BridgeLogLevel, line: string) => void;
}

function writeToConsole(level: BridgeLogLevel, line: string): void {
  if (level === "warn" || level === "error") {
    process.stderr.write(`${line}\n`);
    return;
  }
  process.stdout.write(`${line}\n`);
}

export function parseLogLevel(raw: string | undefined): BridgeLogLevel | undefined {
  const value = raw?.trim().toLowerCase();
  return value !== undefined && value in LEVEL_RANK ? (value as BridgeLogLevel) : undefined;
}

const state: LogState = {
  bridge: undefined,
  threshold: LEVEL_RANK[parseLogLevel(process.env["JAZZ_BOT_LOG_LEVEL"]) ?? DEFAULT_LEVEL],
  // Until a bridge configures a persistent key, refs are stable for this process only.
  chatRefKey: randomBytes(CHAT_REF_KEY_BYTES),
  write: writeToConsole,
};

/**
 * Read the chat-ref key from `dataDir`, creating it on first start. Returns undefined when
 * the directory cannot hold it, and the caller keeps a per-process key.
 */
function loadChatRefKey(dataDir: string): Buffer | undefined {
  const path = join(dataDir, CHAT_REF_KEY_FILE);
  try {
    mkdirSync(dataDir, { recursive: true, mode: DATA_DIRECTORY_MODE });
    writeFileSync(path, randomBytes(CHAT_REF_KEY_BYTES).toString("hex"), {
      flag: "wx",
      mode: CHAT_REF_KEY_MODE,
    });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
      return undefined;
    }
  }
  try {
    const key = Buffer.from(readFileSync(path, "utf8").trim(), "hex");
    return key.length === CHAT_REF_KEY_BYTES ? key : undefined;
  } catch {
    return undefined;
  }
}

function emit(level: BridgeLogLevel, message: string, fields: LogFields): void {
  if (LEVEL_RANK[level] < state.threshold) {
    return;
  }
  const record = {
    at: new Date().toISOString(),
    level,
    ...(state.bridge === undefined ? {} : { bridge: state.bridge }),
    msg: message,
    ...fields,
  };
  let line: string;
  try {
    line = JSON.stringify(record);
  } catch {
    line = JSON.stringify({ at: record.at, level, bridge: state.bridge, msg: message });
  }
  state.write(level, line);
}

function createLogger(baseFields: LogFields): BridgeLogger {
  const logger: BridgeLogger = {
    debug: (message, fields = {}) => emit("debug", message, { ...baseFields, ...fields }),
    info: (message, fields = {}) => emit("info", message, { ...baseFields, ...fields }),
    warn: (message, fields = {}) => emit("warn", message, { ...baseFields, ...fields }),
    error: (message, fields = {}) => emit("error", message, { ...baseFields, ...fields }),
    child: (fields) => createLogger({ ...baseFields, ...fields }),
    forChat: (chatId) => createLogger({ ...baseFields, chat: chatRef(chatId) }),
  };
  return logger;
}

/** The process's bridge logger. */
export const bridgeLog: BridgeLogger = createLogger({});

/** A short id naming one agent run in every line about it. */
export function newRunId(): string {
  return randomBytes(RUN_ID_BYTES).toString("hex");
}

export interface BridgeLogOptions {
  /** The bridge's name on every line ("telegram"). */
  readonly bridge: string;
  /** Where the chat-ref key is kept, so refs survive a restart. */
  readonly dataDir?: string;
  readonly level?: BridgeLogLevel;
  /** Where lines go; for tests. */
  readonly write?: (level: BridgeLogLevel, line: string) => void;
}

/** Name the bridge on every line and load its chat-ref key. Call once, at startup. */
export function configureBridgeLog(options: BridgeLogOptions): void {
  state.bridge = options.bridge;
  if (options.level !== undefined) {
    state.threshold = LEVEL_RANK[options.level];
  }
  if (options.write !== undefined) {
    state.write = options.write;
  }
  if (options.dataDir === undefined) {
    return;
  }
  const key = loadChatRefKey(options.dataDir);
  if (key === undefined) {
    bridgeLog.warn("chat ref key unavailable, refs change on restart", {
      keyFile: CHAT_REF_KEY_FILE,
    });
    return;
  }
  state.chatRefKey = key;
}

/** Back to the defaults; for tests. */
export function resetBridgeLog(): void {
  state.bridge = undefined;
  state.threshold = LEVEL_RANK[DEFAULT_LEVEL];
  state.chatRefKey = randomBytes(CHAT_REF_KEY_BYTES);
  state.write = writeToConsole;
}

/** The conversation's name in log lines: never the chat id itself, which may be a phone number. */
export function chatRef(chatId: string | number): string {
  return createHmac("sha256", state.chatRefKey)
    .update(String(chatId))
    .digest("hex")
    .slice(0, CHAT_REF_HEX_LENGTH);
}

/**
 * Strip anything secret-shaped or identifying and cap the length of a message headed for a
 * log line. A conversation's files live under a directory named after its chat, which can be
 * a phone number, so quoted paths (how Node's fs errors print them) are replaced too.
 */
export function safeErrorText(text: string): string {
  const redacted = text
    .replace(TELEGRAM_TOKEN_PATTERN, "bot<redacted>")
    .replace(QUOTED_ABSOLUTE_PATH_PATTERN, "'<path>'");
  return redacted.length > MAX_ERROR_CHARS ? `${redacted.slice(0, MAX_ERROR_CHARS)}…` : redacted;
}

export type ErrorFields = {
  readonly errorName: string;
  /** The errno-style code (`ENOENT`, `EACCES`) when the error carries one. */
  readonly code?: string;
  readonly error: string;
};

/** The name, code and a bounded, redacted message of a caught value of any shape. */
export function errorFields(error: unknown): ErrorFields {
  if (!(error instanceof Error)) {
    return { errorName: typeof error, error: safeErrorText(String(error)) };
  }
  const { code, path, dest } = error as NodeJS.ErrnoException & { dest?: unknown };
  let message = error.message;
  for (const location of [path, dest]) {
    if (typeof location === "string" && location.length > 0) {
      message = message.split(location).join("<path>");
    }
  }
  return {
    errorName: error.name,
    ...(typeof code === "string" ? { code } : {}),
    error: safeErrorText(message),
  };
}
