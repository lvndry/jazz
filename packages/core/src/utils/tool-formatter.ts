/**
 * User-facing formatting for tool arguments and results in the terminal UI.
 * LLM-context formatting has separate rules in tool-result-formatter.ts.
 */
import path from "node:path";
import chalk from "chalk";
import { DEFAULT_MEMORY_SCOPE } from "@/core/constants/memory";
import { buildMemoryEntryPath } from "@/core/memory/entry-path";
import { isRecord } from "@/core/utils/is-record";
import { abbreviateHomePath } from "./storage";
import { safeString } from "./string";

const MAX_RESULT_DISPLAY_LINES = 12;
const MAX_RESULT_DISPLAY_CHARS = 1200;
// Ctrl+O expansion prints the full payload through Ink — cap it so expanding
// a multi-megabyte tool result can't hang the renderer.
const MAX_EXPANDABLE_CHARS = 100_000;

/** On-screen budget for write_file / edit_file bodies. Ctrl+O expands the rest. */
export const FILE_MUTATION_PREVIEW_CHARS = 150;

/** Diff rows a settled write_file / edit_file receipt shows under its line. */
export const FILE_MUTATION_PREVIEW_LINES = 10;

const FILE_MUTATION_EXPAND_HINT = "… · ctrl+e to expand";
const ESC = "\u001b";
const SGR_PATTERN = new RegExp(`${ESC}\\[[0-9;]*m`, "g");

function stripSgr(text: string): string {
  return text.replace(SGR_PATTERN, "");
}

export function isFileMutationTool(toolName: string): boolean {
  return (
    toolName === "write_file" ||
    toolName === "execute_write_file" ||
    toolName === "edit_file" ||
    toolName === "execute_edit_file"
  );
}

/**
 * A tool whose receipt renders a `diff`/`fullDiff` under its line: the file
 * mutation tools plus `manage_memory`, which rewrites one small entry per call
 * and diffs the old claim against the new one.
 */
export function isDiffReceiptTool(toolName: string): boolean {
  return isFileMutationTool(toolName) || toolName === "manage_memory";
}

/**
 * Collapse a write/edit body to a single-line preview. Newlines become spaces
 * so the live zone and receipt stay one row.
 */
export function fileMutationPreview(
  content: string,
  maxChars: number = FILE_MUTATION_PREVIEW_CHARS,
): string {
  const collapsed = content.replace(/\s+/g, " ").trim();
  if (collapsed.length === 0) {
    return "";
  }
  if (collapsed.length <= maxChars) {
    return collapsed;
  }
  return `${collapsed.slice(0, maxChars)}…`;
}

function extractFileMutationContent(toolName: string, args: Record<string, unknown>): string {
  if (toolName === "write_file" || toolName === "execute_write_file") {
    return safeString(args["content"]);
  }
  const edits = args["edits"];
  if (!Array.isArray(edits)) {
    return "";
  }
  const parts: string[] = [];
  for (const edit of edits) {
    if (!isRecord(edit)) {
      continue;
    }
    const record = edit;
    const content = safeString(record["content"]);
    if (content.length > 0) {
      parts.push(content);
      continue;
    }
    const replacement = safeString(record["replacement"]);
    if (replacement.length > 0) {
      parts.push(replacement);
      continue;
    }
    const pattern = safeString(record["pattern"]);
    if (pattern.length > 0) {
      parts.push(pattern);
    }
  }
  return parts.join("\n");
}

function truncateFileMutationDisplay(text: string): string {
  const visible = stripSgr(text.replace(/\r\n/g, "\n")).trim();
  if (visible.length === 0) {
    return "";
  }
  if (visible.length <= FILE_MUTATION_PREVIEW_CHARS) {
    return visible;
  }
  return `${visible.slice(0, FILE_MUTATION_PREVIEW_CHARS).trimEnd()}${FILE_MUTATION_EXPAND_HINT}`;
}

export interface FileMutationDiffPreview {
  readonly lines: readonly string[];
  readonly hiddenLines: number;
}

function parseFileMutationResult(result: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(result);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function diffBodyLines(diff: string): string[] {
  const lines = stripSgr(diff).replace(/\r\n/g, "\n").split("\n");
  const body = lines.filter((line) => !line.startsWith("--- ") && !line.startsWith("+++ "));
  while (body.length > 0 && body[body.length - 1]?.trim() === "") {
    body.pop();
  }
  return body;
}

/** True when a diff has more rows than a receipt shows, so the rest sits behind the expand key. */
export function diffExceedsPreview(diff: string): boolean {
  return diffBodyLines(diff).length > FILE_MUTATION_PREVIEW_LINES;
}

/**
 * The first rows of a write/edit result's diff for its receipt, without the `---`/`+++`
 * headers (the path is already on the receipt). Null when the result holds no diff to show.
 *
 * A created file keeps its one-line `+ Created file:` summary as the preview: there is no
 * old content to diff against, so that line is the only thing on screen that says what
 * happened, and the expand key reveals the whole file underneath it.
 */
export function fileMutationDiffPreview(
  result: string,
  maxLines: number = FILE_MUTATION_PREVIEW_LINES,
): FileMutationDiffPreview | null {
  const record = parseFileMutationResult(result);
  if (record === null) {
    return null;
  }
  const fullDiff = record["fullDiff"];
  const diff = record["diff"];
  const source =
    typeof fullDiff === "string" && fullDiff.length > 0
      ? fullDiff
      : typeof diff === "string"
        ? diff
        : "";
  const body = diffBodyLines(source);
  if (body.length === 0) {
    return null;
  }
  const truncatedInResult =
    record["wasTruncated"] === true && !(typeof fullDiff === "string" && fullDiff.length > 0);
  const hidden = Math.max(0, body.length - maxLines);
  return {
    lines: body.slice(0, maxLines),
    hiddenLines: truncatedInResult ? Math.max(hidden, 1) : hidden,
  };
}

/**
 * The full write/edit diff, what the expand key reveals behind the receipt's preview.
 * Prefers `fullDiff` (the untruncated patch) and falls back to `diff`.
 * Null when the result holds no diff, or when the receipt's preview already shows
 * everything, so a small edit has nothing to expand. Plain text — the diff generator
 * tints its output, renderers that color by the `+`/`-` prefix strip it first.
 */
export function fileMutationDiffText(result: string): string | null {
  const record = parseFileMutationResult(result);
  if (record === null) {
    return null;
  }
  const fullDiff = record["fullDiff"];
  const diff = record["diff"];
  const payload =
    typeof fullDiff === "string" && fullDiff.length > 0
      ? fullDiff
      : typeof diff === "string"
        ? diff
        : "";
  if (payload.length === 0) {
    return null;
  }
  const wasTruncated = record["wasTruncated"] === true;
  if (!wasTruncated && !diffExceedsPreview(payload)) {
    return null;
  }
  if (payload.length > MAX_EXPANDABLE_CHARS) {
    return (
      stripSgr(payload).slice(0, MAX_EXPANDABLE_CHARS).trimEnd() +
      "\n… output capped at 100k characters"
    );
  }
  return stripSgr(payload);
}

type FormatStyle = "plain" | "colored";

/**
 * Merge an http_request `query` argument into the displayed URL so searches
 * read as the request actually sent (`…/html/?q=…`), not the bare base URL.
 */
function appendQueryParams(url: string, query: unknown): string {
  if (!isRecord(query)) {
    return url;
  }
  const entries = Object.entries(query).filter(
    ([, value]) => value !== undefined && value !== null,
  );
  if (entries.length === 0) {
    return url;
  }
  const queryString = entries
    .map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(safeString(value))}`)
    .join("&");
  return `${url}${url.includes("?") ? "&" : "?"}${queryString}`;
}

interface FormatOptions {
  style?: FormatStyle;
  /** Executor hints for display (e.g. web_search backend: builtin vs configured provider). */
  metadata?: Record<string, unknown>;
}

/**
 * Format the tool name for display, folding in the backing provider when the
 * executor supplied one — e.g. `web_search(brave)`. Keeps the provider glued
 * to the name so it can never be mistaken for an argument or a concurrency
 * marker in the tool line.
 */
export function formatToolDisplayName(
  toolName: string,
  metadata?: Record<string, unknown>,
): string {
  const provider = safeString(metadata?.["provider"]);
  return provider ? `${toolName}(${provider})` : toolName;
}

const MAX_ARG_VALUE_LENGTH = 240;

function formatArgValue(value: unknown, maxLength: number = MAX_ARG_VALUE_LENGTH): string {
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) {
      return "";
    }
    return trimmed.length > maxLength ? `${trimmed.slice(0, maxLength)}…` : trimmed;
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  try {
    const json = JSON.stringify(value);
    if (json === undefined || json === "{}" || json === "[]") {
      return "";
    }
    return json.length > maxLength ? `${json.slice(0, maxLength)}…` : json;
  } catch {
    return "";
  }
}

/**
 * Format tool arguments for display
 * Shows relevant parameters for each tool type
 *
 * @param toolName - Registered tool name used to select relevant fields.
 * @param args - Raw tool arguments.
 * @param options - Plain or colored style plus optional executor metadata.
 */
export function formatToolArguments(
  toolName: string,
  args?: Record<string, unknown>,
  options: FormatOptions = { style: "colored" },
): string {
  const style = options.style ?? "colored";
  const usePlain = style === "plain";

  if ((!args || Object.keys(args).length === 0) && toolName !== "view_memory") {
    return "";
  }

  // Helper to format key-value pairs
  function formatKeyValue(key: string, value: string): string {
    if (usePlain) {
      return `${key}: ${value}`;
    }
    return ` ${chalk.dim(`${key}:`)} ${chalk.cyan(value)}`;
  }

  // Helper to format parts list
  function formatParts(parts: string[]): string {
    if (parts.length === 0) {
      return "";
    }
    if (usePlain) {
      return `{ ${parts.join(", ")} }`;
    }
    return parts.join("");
  }

  const toolArgs = args ?? {};

  // Format arguments based on tool type
  switch (toolName) {
    case "view_memory": {
      const query = safeString(toolArgs["query"]);
      if (query.length > 0) {
        return formatParts([formatKeyValue("query", query)]);
      }
      const path = safeString(toolArgs["path"]);
      const displayPath = path.trim().length === 0 || path === "/" ? "/" : path;
      const parts: string[] = [formatKeyValue("path", displayPath)];
      const range = toolArgs["view_range"];
      if (Array.isArray(range) && range.length === 2) {
        const start = formatArgValue(range[0]);
        const end = formatArgValue(range[1]);
        if (start.length > 0 && end.length > 0) {
          const span = `${start}–${end}`;
          parts.push(usePlain ? `lines: ${span}` : ` ${chalk.dim(`lines: ${span}`)}`);
        }
      }
      return formatParts(parts);
    }
    case "read_file": {
      const parts: string[] = [];
      const path = safeString(toolArgs["path"] || toolArgs["filePath"]);
      if (path) {
        if (usePlain) {
          parts.push(`file: ${path}`);
        } else {
          parts.push(formatKeyValue("file", path));
        }
      }
      const startLine = toolArgs["startLine"];
      const endLine = toolArgs["endLine"];
      if (typeof startLine === "number" || typeof endLine === "number") {
        const start = typeof startLine === "number" ? startLine : undefined;
        const end = typeof endLine === "number" ? endLine : undefined;
        if (start && end) {
          parts.push(
            usePlain ? `lines: ${start}-${end}` : ` ${chalk.dim(`lines: ${start}-${end}`)}`,
          );
        } else if (start) {
          parts.push(usePlain ? `from line: ${start}` : ` ${chalk.dim(`from line: ${start}`)}`);
        } else if (end) {
          parts.push(usePlain ? `to line: ${end}` : ` ${chalk.dim(`to line: ${end}`)}`);
        }
      }
      return formatParts(parts);
    }
    case "grep": {
      const parts: string[] = [];
      const pattern = safeString(toolArgs["pattern"]);
      if (pattern) {
        if (usePlain) {
          parts.push(`pattern: ${pattern}`);
        } else {
          parts.push(formatKeyValue("pattern", pattern));
        }
      }
      const path = safeString(toolArgs["path"]);
      if (path) {
        if (usePlain) {
          parts.push(`in: ${path}`);
        } else {
          parts.push(` ${chalk.dim(`in: ${path}`)}`);
        }
      }
      const flags: string[] = [];
      if (toolArgs["recursive"] === true) {
        flags.push("--recursive");
      }
      if (toolArgs["ignoreCase"] === true) {
        flags.push("--ignore-case");
      }
      const rawPattern = toolArgs["pattern"];
      if (
        toolArgs["regex"] === true ||
        (typeof rawPattern === "string" && rawPattern.startsWith("re:"))
      ) {
        flags.push("--regex");
      }
      if (toolArgs["filePattern"]) {
        const filePattern = safeString(toolArgs["filePattern"]);
        if (filePattern) {
          flags.push(`--include=${filePattern}`);
        }
      }
      if (toolArgs["exclude"]) {
        const exclude = safeString(toolArgs["exclude"]);
        if (exclude) {
          flags.push(`--exclude=${exclude}`);
        }
      }
      if (toolArgs["excludeDir"]) {
        const excludeDir = safeString(toolArgs["excludeDir"]);
        if (excludeDir) {
          flags.push(`--exclude-dir=${excludeDir}`);
        }
      }
      if (flags.length > 0) {
        parts.push(
          usePlain ? `flags: ${flags.join(" ")}` : ` ${chalk.dim(`flags: ${flags.join(" ")}`)}`,
        );
      }
      if (toolArgs["maxResults"]) {
        const maxResults = safeString(toolArgs["maxResults"]);
        if (maxResults) {
          parts.push(usePlain ? `max: ${maxResults}` : ` ${chalk.dim(`max: ${maxResults}`)}`);
        }
      }

      if (toolArgs["contextLines"]) {
        const contextLines = safeString(toolArgs["contextLines"]);
        if (contextLines) {
          parts.push(
            usePlain ? `context: ${contextLines}` : ` ${chalk.dim(`context: ${contextLines}`)}`,
          );
        }
      }
      return formatParts(parts);
    }
    case "write_file":
    case "execute_write_file":
    case "edit_file":
    case "execute_edit_file": {
      const path = safeString(toolArgs["path"] || toolArgs["filePath"]);
      const preview = fileMutationPreview(extractFileMutationContent(toolName, toolArgs));
      if (!path && preview.length === 0) {
        return "";
      }
      if (usePlain) {
        const parts: string[] = [];
        if (path) {
          parts.push(`file: ${path}`);
        }
        if (preview.length > 0) {
          parts.push(preview);
        }
        return parts.join("  ");
      }
      const colored: string[] = [];
      if (path) {
        colored.push(formatKeyValue("file", path));
      }
      if (preview.length > 0) {
        colored.push(` ${chalk.cyan(preview)}`);
      }
      return colored.join("");
    }
    case "cd": {
      const to = safeString(toolArgs["path"] || toolArgs["directory"]);
      if (!to) {
        return "";
      }
      return usePlain ? `{ path: ${to} }` : ` ${chalk.dim("→")} ${chalk.cyan(to)}`;
    }
    case "ls": {
      const parts: string[] = [];
      const dir = safeString(toolArgs["path"]);
      if (dir) {
        if (usePlain) {
          parts.push(`dir: ${dir}`);
        } else {
          parts.push(formatKeyValue("dir", dir));
        }
      }
      if (toolArgs["all"] === true) {
        parts.push(usePlain ? "--all" : ` ${chalk.dim("--all")}`);
      }
      if (toolArgs["long"] === true) {
        parts.push(usePlain ? "--long" : ` ${chalk.dim("--long")}`);
      }
      return formatParts(parts);
    }
    case "find": {
      const parts: string[] = [];
      const searchPath = safeString(toolArgs["path"]);
      if (searchPath) {
        if (usePlain) {
          parts.push(`path: ${searchPath}`);
        } else {
          parts.push(formatKeyValue("path", searchPath));
        }
      }
      const name = safeString(toolArgs["name"]);
      if (name) {
        if (usePlain) {
          parts.push(`name: ${name}`);
        } else {
          parts.push(formatKeyValue("name", name));
        }
      }
      const type = safeString(toolArgs["type"]);
      if (type) {
        if (usePlain) {
          parts.push(`type: ${type}`);
        } else {
          parts.push(formatKeyValue("type", type));
        }
      }
      return formatParts(parts);
    }
    case "execute_command":
    case "execute_execute_command": {
      const command = safeString(toolArgs["command"]);
      if (!command) {
        return "";
      }
      return usePlain
        ? `{ command: "${command}" }`
        : ` ${chalk.dim("command:")} ${chalk.cyan(command)}`;
    }
    case "http_request": {
      const parts: string[] = [];
      const method = safeString(toolArgs["method"] || "GET");
      if (usePlain) {
        parts.push(`method: ${method}`);
      } else {
        parts.push(` ${chalk.dim(`${method}:`)}`);
      }
      const url = safeString(toolArgs["url"]);
      if (url) {
        const resolvedUrl = appendQueryParams(url, toolArgs["query"]);
        if (usePlain) {
          parts.push(`url: ${resolvedUrl}`);
        } else {
          parts.push(` ${chalk.cyan(resolvedUrl)}`);
        }
      }
      return formatParts(parts);
    }
    case "web_search": {
      // Check common query argument names across providers. The provider
      // itself renders inside the tool name via formatToolDisplayName.
      const query = safeString(toolArgs["query"] || toolArgs["search_query"] || toolArgs["q"]);
      if (!query) {
        return "";
      }
      return usePlain ? `{ query: "${query}" }` : formatKeyValue("query", query);
    }
    case "mkdir": {
      const dirPath = safeString(toolArgs["path"]);
      if (!dirPath) {
        return "";
      }
      return usePlain ? `{ path: ${dirPath} }` : formatKeyValue("path", dirPath);
    }
    case "manage_todos": {
      const todos = toolArgs["todos"];
      if (!Array.isArray(todos)) {
        return "";
      }
      const ordered = todos
        .filter((todo): todo is Record<string, unknown> => isRecord(todo))
        .sort((left, right) => {
          const ai = left["status"] === "in_progress" ? 0 : 1;
          const bi = right["status"] === "in_progress" ? 0 : 1;
          return ai - bi;
        });
      const lines = ordered.flatMap((item) => {
        const content = safeString(item["content"]);
        if (!content) {
          return [];
        }
        const status = safeString(item["status"]) || "unknown";
        const priority = safeString(item["priority"]);
        const glyph =
          status === "completed"
            ? "✓"
            : status === "in_progress"
              ? "◐"
              : status === "cancelled"
                ? "✗"
                : "○";
        if (usePlain) {
          return [priority ? `${glyph} ${content} (${priority})` : `${glyph} ${content}`];
        }
        const mark = chalk.dim(glyph);
        return [
          priority ? `${mark} ${content} ${chalk.dim(`(${priority})`)}` : `${mark} ${content}`,
        ];
      });
      if (lines.length === 0) {
        return "";
      }
      // The band can't grow unbounded: window long lists and surface the rest.
      const WINDOW = 8;
      if (usePlain && lines.length > WINDOW) {
        const shown = lines.slice(0, WINDOW - 1);
        const overflow = lines.length - (WINDOW - 1);
        return `\n${shown.join("\n")}\n+${overflow} more`;
      }
      return `\n${lines.join("\n")}`;
    }
    default: {
      const keys = Object.keys(toolArgs).slice(0, usePlain ? 3 : 2);
      const parts: string[] = [];
      for (const key of keys) {
        const valueStr = formatArgValue(toolArgs[key]);
        if (valueStr.length === 0) {
          continue;
        }
        parts.push(
          usePlain ? `${key}: ${valueStr}` : `${chalk.dim(`${key}:`)} ${chalk.cyan(valueStr)}`,
        );
      }
      if (parts.length === 0) {
        return "";
      }
      return usePlain ? `{ ${parts.join(", ")} }` : ` ${parts.join(", ")}`;
    }
  }
}

/**
 * Arguments as a short phrase for a live tool row or a settled receipt, read
 * next to the tool's name: `README.md 1–300`, `"TODO" in src`, `git status`.
 * Key names are left out where the tool makes their meaning plain, and paths
 * are shown relative to the working directory, or under `~`.
 *
 * The first word is the path whenever the tool acts on a file, which is how a
 * renderer picks the language to highlight a file mutation's preview in.
 */
export function compactToolArguments(
  toolName: string,
  args?: Record<string, unknown>,
  workingDirectory: string = process.cwd(),
): string {
  const toolArgs = args ?? {};
  const shown = (value: unknown): string => displayPath(safeString(value), workingDirectory);
  const quoted = (value: unknown): string => {
    const text = safeString(value);
    return text.length === 0 ? "" : `"${text}"`;
  };
  const join = (...parts: readonly string[]): string =>
    parts.filter((part) => part.length > 0).join(" ");

  switch (toolName) {
    case "read_file":
      return join(
        shown(toolArgs["path"] || toolArgs["filePath"]),
        lineSpan(toolArgs["startLine"], toolArgs["endLine"]),
      );
    case "view_memory": {
      const range = toolArgs["view_range"];
      const memoryPath = safeString(toolArgs["path"]);
      if (safeString(toolArgs["query"]).length > 0) {
        return quoted(toolArgs["query"]);
      }
      return join(
        memoryPath.trim().length === 0 ? "/" : memoryPath,
        Array.isArray(range) && range.length === 2 ? lineSpan(range[0], range[1]) : "",
      );
    }
    case "write_file":
    case "execute_write_file":
    case "edit_file":
    case "execute_edit_file": {
      const preview = fileMutationPreview(extractFileMutationContent(toolName, toolArgs));
      const target = shown(toolArgs["path"] || toolArgs["filePath"]);
      return [target, preview].filter((part) => part.length > 0).join("  ");
    }
    case "ls":
    case "cd":
    case "mkdir":
      return shown(toolArgs["path"] || toolArgs["directory"]) || ".";
    case "find": {
      const name = quoted(toolArgs["name"]);
      const where = shown(toolArgs["path"]);
      return join(name, name.length > 0 && where.length > 0 ? "in" : "", where);
    }
    case "grep": {
      const pattern = quoted(toolArgs["pattern"]);
      const where = shown(toolArgs["path"]);
      return join(pattern, pattern.length > 0 && where.length > 0 ? "in" : "", where);
    }
    case "execute_command":
    case "execute_execute_command":
      return safeString(toolArgs["command"]);
    case "http_request": {
      const url = safeString(toolArgs["url"]);
      if (url.length === 0) {
        return "";
      }
      return join(
        safeString(toolArgs["method"] || "GET"),
        appendQueryParams(url, toolArgs["query"]),
      );
    }
    case "web_search":
      return quoted(toolArgs["query"] || toolArgs["search_query"] || toolArgs["q"]);
    case "manage_todos":
      // The plan is drawn from the arguments themselves; there is nothing to add beside the name.
      return "";
    case "manage_memory": {
      const command = safeString(toolArgs["command"]);
      if (command.length === 0) {
        return "";
      }
      if (command === "create") {
        // Mirror the tool: an omitted scope lands in the shared default scope.
        const scope = safeString(toolArgs["scope"]) || DEFAULT_MEMORY_SCOPE;
        const subject = safeString(toolArgs["subject"]);
        const topic = safeString(toolArgs["topic"]);
        if (scope.length === 0 || subject.length === 0) {
          return command;
        }
        const target = buildMemoryEntryPath({
          scope,
          subject,
          ...(toolArgs["applies_to"] === "every_task" ? {} : { topic }),
        });
        return join(command, target);
      }
      return join(command, safeString(toolArgs["path"] || toolArgs["old_path"]));
    }
    default: {
      const formatted = formatToolArguments(toolName, args, { style: "plain" }).trim();
      if (formatted.startsWith("{") && formatted.endsWith("}")) {
        return formatted.slice(1, -1).trim();
      }
      return formatted;
    }
  }
}

/** `12–40`, `from 12`, `to 40`, or nothing. */
function lineSpan(start: unknown, end: unknown): string {
  const first = typeof start === "number" ? start : undefined;
  const last = typeof end === "number" ? end : undefined;
  if (first !== undefined && last !== undefined) {
    return `${String(first)}–${String(last)}`;
  }
  if (first !== undefined) {
    return `from ${String(first)}`;
  }
  if (last !== undefined) {
    return `to ${String(last)}`;
  }
  return "";
}

/** A path as a person reads it: relative inside the working directory, `~` under home. */
function displayPath(target: string, workingDirectory: string): string {
  if (target.length === 0) {
    return "";
  }
  if (target === workingDirectory) {
    return ".";
  }
  const prefix = workingDirectory.endsWith(path.sep)
    ? workingDirectory
    : workingDirectory + path.sep;
  if (workingDirectory.length > 0 && target.startsWith(prefix)) {
    return target.slice(prefix.length);
  }
  return abbreviateHomePath(target);
}

/**
 * Summarize load_skill tool payload when the stream passes JSON.stringify(innerResult)
 * (a string body), not the full { success, result } envelope.
 */
function formatLoadSkillStringBody(body: string): string {
  const firstLine = body.split("\n")[0]?.trim() ?? "";
  const loaded = /^Loaded skill:\s*(.+)$/.exec(firstLine);
  if (loaded) {
    return ` ${chalk.dim(`(loaded · ${loaded[1]})`)}`;
  }
  return ` ${chalk.dim("(loaded)")}`;
}

/** Same as formatLoadSkillStringBody for load_skill_section payloads. */
function formatLoadSkillSectionStringBody(body: string): string {
  const section = /^Loaded section '([^']*)' from skill '([^']*)':/.exec(body);
  if (section) {
    return ` ${chalk.dim(`(section · ${section[2]}/${section[1]})`)}`;
  }
  return ` ${chalk.dim("(loaded)")}`;
}

/**
 * If a tool result is large enough that the displayed summary truncates it,
 * return the full (pretty-printed when JSON) text for Ctrl+O expansion.
 * Returns null when the result fits on screen untruncated.
 *
 * The truncation DECISION uses the raw text — the same signal that drives
 * the on-screen `ctrl+o to expand` hint — so hint and payload can't desync
 * (a pretty-printed form that expands past the caps must not clobber the
 * stored expandable output of a previous, visibly truncated tool).
 */
export function expandableToolResultPayload(result: string): string | null {
  const normalized = result.replace(/\r\n/g, "\n").trim();
  if (!normalized) {
    return null;
  }
  const withinCaps =
    normalized.split("\n").length <= MAX_RESULT_DISPLAY_LINES &&
    normalized.length <= MAX_RESULT_DISPLAY_CHARS;
  if (withinCaps) {
    return null;
  }
  let pretty = normalized;
  try {
    pretty = JSON.stringify(JSON.parse(normalized), null, 2);
  } catch {
    // Not JSON — expand the raw text as-is.
  }
  if (pretty.length > MAX_EXPANDABLE_CHARS) {
    return pretty.slice(0, MAX_EXPANDABLE_CHARS).trimEnd() + "\n… output capped at 100k characters";
  }
  return pretty;
}

/**
 * Format tool result for display
 * Shows relevant summary information for each tool type
 */
export function formatToolResult(toolName: string, result: string): string {
  function truncateDisplayText(text: string): string {
    const normalized = text.replace(/\r\n/g, "\n").trim();
    if (!normalized) {
      return "";
    }

    const lines = normalized.split("\n");
    const visibleLines = lines.slice(0, MAX_RESULT_DISPLAY_LINES);
    const omittedLines = lines.length - visibleLines.length;

    let output = visibleLines.join("\n");
    let charTruncated = false;
    if (output.length > MAX_RESULT_DISPLAY_CHARS) {
      output = output.slice(0, MAX_RESULT_DISPLAY_CHARS).trimEnd() + "…";
      charTruncated = true;
    }
    if (omittedLines > 0) {
      output += `\n… ${omittedLines} more line${omittedLines === 1 ? "" : "s"} · ctrl+o to expand`;
    } else if (charTruncated) {
      output += `\n… output capped · ctrl+o to expand`;
    }
    return output;
  }

  function formatTodoList(parsedResult: Record<string, unknown>): string {
    const todos = Array.isArray(parsedResult["todos"]) ? parsedResult["todos"] : [];
    if (todos.length === 0) {
      return safeString(parsedResult["message"]);
    }

    const lines = todos.flatMap((todo) => {
      if (!isRecord(todo)) {
        return [];
      }
      const item = todo;
      const content = safeString(item["content"]);
      if (!content) {
        return [];
      }

      const status = safeString(item["status"]) || "unknown";
      const priority = safeString(item["priority"]);
      const glyph =
        status === "completed"
          ? "✓"
          : status === "in_progress"
            ? "◐"
            : status === "cancelled"
              ? "✗"
              : "○";
      return [priority ? `${glyph} ${content} (${priority})` : `${glyph} ${content}`];
    });

    return lines.join("\n");
  }

  function formatContextInfo(parsedResult: Record<string, unknown>): string {
    const estimatedTokensUsed = safeString(parsedResult["estimatedTokensUsed"]);
    const maxTokens = safeString(parsedResult["maxTokens"]);
    const remainingTokens = safeString(parsedResult["remainingTokens"]);
    const percentUsed = safeString(parsedResult["percentUsed"]);
    const compactsAtPercent = safeString(parsedResult["compactsAtPercent"]);
    const recommendation = safeString(parsedResult["recommendation"]);

    const lines = [
      estimatedTokensUsed ? `estimatedTokensUsed: ${estimatedTokensUsed}` : "",
      maxTokens ? `maxTokens: ${maxTokens}` : "",
      remainingTokens ? `remainingTokens: ${remainingTokens}` : "",
      percentUsed ? `percentUsed: ${percentUsed}%` : "",
      compactsAtPercent ? `compactsAtPercent: ${compactsAtPercent}%` : "",
      recommendation ? `recommendation: ${recommendation}` : "",
    ].filter((line) => line.length > 0);

    return lines.join("\n");
  }

  function formatReadFileResult(parsedResult: Record<string, unknown>): string {
    const path = safeString(parsedResult["path"]);
    const content = safeString(parsedResult["content"]);
    const truncated = parsedResult["truncated"] === true;
    const lines: string[] = [];

    if (path) {
      lines.push(path);
    }
    if (content) {
      if (lines.length > 0) {
        lines.push("");
      }
      lines.push(content);
    }
    if (truncated) {
      lines.push("");
      lines.push("[truncated]");
    }

    return lines.join("\n");
  }

  function formatCommandResult(parsedResult: Record<string, unknown>): string {
    const stdout = safeString(parsedResult["stdout"]);
    const stderr = safeString(parsedResult["stderr"]);
    const exitCode = safeString(parsedResult["exitCode"]);
    const failed = exitCode !== "" && exitCode !== "0";

    if (!stdout && !stderr) {
      return failed ? `failed (exit code ${exitCode}), no output` : "no output";
    }

    const lines: string[] = [];
    if (stdout) {
      lines.push(stdout);
    }
    if (stderr) {
      if (stdout) {
        lines.push("");
      }
      lines.push("stderr:");
      lines.push(stderr);
    }
    if (failed) {
      lines.push("");
      lines.push(`failed (exit code ${exitCode})`);
    }

    return lines.join("\n");
  }

  function formatGenericObject(parsedResult: Record<string, unknown>): string {
    const formatted = parsedResult["formatted"];
    if (typeof formatted === "string" && formatted.trim().length > 0) {
      return formatted;
    }
    const content = parsedResult["content"];
    if (typeof content === "string" && content.trim().length > 0) {
      return content;
    }
    const message = parsedResult["message"];
    if (typeof message === "string" && message.trim().length > 0) {
      return message;
    }
    const scalars: string[] = [];
    for (const [key, value] of Object.entries(parsedResult)) {
      if (typeof value !== "string" && typeof value !== "number" && typeof value !== "boolean") {
        continue;
      }
      const text = typeof value === "string" ? value.trim() : String(value);
      if (text.length === 0) {
        continue;
      }
      scalars.push(`${key}: ${text}`);
      if (scalars.length >= 3) {
        break;
      }
    }
    if (scalars.length > 0) {
      return scalars.join(" · ");
    }
    return JSON.stringify(parsedResult, null, 2);
  }

  try {
    const parsed: unknown = JSON.parse(result);
    if (toolName === "load_skill" && typeof parsed === "string") {
      return formatLoadSkillStringBody(parsed);
    }
    if (toolName === "load_skill_section" && typeof parsed === "string") {
      return formatLoadSkillSectionStringBody(parsed);
    }
    if (typeof parsed === "string" || typeof parsed === "number" || typeof parsed === "boolean") {
      return truncateDisplayText(String(parsed));
    }
    if (parsed === null) {
      return "null";
    }
    if (Array.isArray(parsed)) {
      const parsedArray: readonly unknown[] = parsed;
      return truncateDisplayText(JSON.stringify(parsedArray, null, 2));
    }

    const parsedResult = parsed as Record<string, unknown>;

    switch (toolName) {
      case "list_todos":
        return truncateDisplayText(formatTodoList(parsedResult));
      case "manage_todos":
        return truncateDisplayText(
          formatTodoList(parsedResult) || safeString(parsedResult["message"]),
        );
      case "context_info":
        return truncateDisplayText(formatContextInfo(parsedResult));
      case "load_skill":
      case "load_skill_section": {
        if (parsedResult["success"] === true) {
          return ` ${chalk.dim("(loaded)")}`;
        }
        return ` ${chalk.red(`(error: ${safeString(parsedResult["error"] || parsedResult["result"])})`)}`;
      }
      case "spawn_subagent": {
        if (parsedResult["success"] === true) {
          return ` ${chalk.dim("(sub-agent completed)")}`;
        }
        return ` ${chalk.red(`(error: ${safeString(parsedResult["error"] || parsedResult["result"])})`)}`;
      }
      case "grep": {
        const matches = parsedResult["matches"] || parsedResult;
        const count = Array.isArray(matches) ? matches.length : 0;
        return count > 0 ? ` ${chalk.dim(`(${count} match${count !== 1 ? "es" : ""})`)}` : "";
      }
      case "ls": {
        const items = parsedResult["items"] || parsedResult["files"] || parsedResult;
        const count = Array.isArray(items) ? items.length : 0;
        return count > 0 ? ` ${chalk.dim(`(${count} item${count !== 1 ? "s" : ""})`)}` : "";
      }
      case "read_file": {
        return truncateDisplayText(formatReadFileResult(parsedResult));
      }
      case "cd": {
        const newPath = safeString(parsedResult["path"] || parsedResult["currentDirectory"]);
        return newPath ? ` ${chalk.dim("→")} ${chalk.cyan(newPath)}` : "";
      }
      case "execute_command":
      case "execute_execute_command": {
        return truncateDisplayText(formatCommandResult(parsedResult));
      }
      case "http_request": {
        const status = parsedResult["statusCode"];
        if (status !== undefined && status !== null) {
          const statusStr = safeString(status);
          return statusStr ? ` ${chalk.dim(`(${statusStr})`)}` : "";
        }
        return "";
      }
      case "edit_file":
      case "execute_edit_file":
      case "write_file":
      case "execute_write_file": {
        const diff = parsedResult["diff"];
        if (typeof diff === "string" && diff.length > 0) {
          return truncateFileMutationDisplay(diff);
        }
        return "";
      }
      case "read_pdf": {
        const pageCount = parsedResult["pageCount"];
        const pagesExtracted = parsedResult["pagesExtracted"];
        const truncated = parsedResult["truncated"];
        const path = parsedResult["path"];
        const tables = parsedResult["tables"];
        const totalLines = parsedResult["totalLines"];
        const summaryParts: string[] = [];
        if (path) {
          summaryParts.push(`file: ${safeString(path)}`);
        }
        if (Array.isArray(pagesExtracted) && pagesExtracted.length > 0) {
          summaryParts.push(`pages: ${pagesExtracted.join(", ")}`);
        }
        if (typeof pageCount === "number") {
          summaryParts.push(`total: ${pageCount}`);
        }
        if (typeof totalLines === "number") {
          summaryParts.push(`lines: ${totalLines}`);
        }
        if (Array.isArray(tables)) {
          summaryParts.push(`tables: ${tables.length}`);
        }
        if (truncated) {
          summaryParts.push(chalk.yellow("truncated"));
        }
        return summaryParts.length > 0
          ? ` ${chalk.dim("(")}${summaryParts.join(", ")}${chalk.dim(")")}`
          : "";
      }
      default:
        return truncateDisplayText(formatGenericObject(parsedResult));
    }
  } catch {
    return truncateDisplayText(result);
  }
}
