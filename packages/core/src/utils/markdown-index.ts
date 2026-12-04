/**
 * Best-effort discovery and caching of frontmatter-backed Markdown definitions.
 *
 * Skills, workflows, and personas share this index machinery. Individual
 * malformed definitions are skipped so one bad file cannot hide valid peers.
 */
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { Effect } from "effect";
import glob from "fast-glob";
import matter from "gray-matter";
import { logWhenProvided } from "@/core/interfaces/logger";
import { errorLogFields, toError } from "@/core/utils/errors";
import { stateDirectoryMode, stateFileMode } from "@/core/utils/private-mode";

export interface NamedIndexItem {
  readonly name: string;
}

export interface ScanMarkdownIndexOptions<T> {
  readonly dir: string;
  readonly fileName: string;
  readonly depth: number;
  readonly ignore?: readonly string[];
  readonly dot?: boolean;
  readonly parse: (data: Record<string, unknown>, definitionDir: string) => T | null;
}

/**
 * Scan `dir` for markdown definitions like `SKILL.md` or `WORKFLOW.md` in nested folders,
 * parse frontmatter, and return the resulting index entries.
 *
 * An unreadable file, malformed frontmatter, or missing required fields skips that one entry
 * (logged with the definition's folder name) and the scan goes on.
 */
export function scanMarkdownIndex<T>(
  options: ScanMarkdownIndexOptions<T>,
): Effect.Effect<readonly T[], Error> {
  return Effect.gen(function* () {
    const stat = yield* Effect.tryPromise({
      try: () => fs.stat(options.dir),
      catch: toError,
    }).pipe(Effect.catch(() => Effect.succeed(null)));

    if (!stat || !stat.isDirectory()) {
      return [];
    }

    const patterns = [`**/${options.fileName}`];
    const ignore = options.ignore ?? ["**/node_modules/**", "**/.git/**"];

    const matches = yield* Effect.tryPromise({
      try: () =>
        glob(patterns, {
          cwd: options.dir,
          deep: options.depth,
          ignore: Array.from(ignore),
          absolute: true,
          caseSensitiveMatch: false,
          suppressErrors: true,
          dot: options.dot ?? false,
        }),
      catch: toError,
    });

    const scanStartedAt = Date.now();
    const items: T[] = [];
    let skipped = 0;
    for (const match of matches) {
      const definition = path.basename(path.dirname(match));
      const content = yield* Effect.tryPromise({
        try: () => fs.readFile(match, "utf-8"),
        catch: toError,
      }).pipe(Effect.result);
      if (content._tag === "Failure") {
        skipped += 1;
        yield* logWhenProvided("warn", "Markdown definition skipped", {
          index: options.fileName,
          definition,
          reason: "unreadable",
          ...errorLogFields(content.failure),
        });
        continue;
      }
      let data: Record<string, unknown>;
      try {
        data = matter(content.success).data;
      } catch (error) {
        skipped += 1;
        yield* logWhenProvided("warn", "Markdown definition skipped", {
          index: options.fileName,
          definition,
          reason: "invalid_frontmatter",
          ...errorLogFields(error),
        });
        continue;
      }
      const parsed = options.parse(data, path.dirname(match));
      if (parsed) {
        items.push(parsed);
      } else {
        skipped += 1;
        yield* logWhenProvided("warn", "Markdown definition skipped", {
          index: options.fileName,
          definition,
          reason: "missing_required_fields",
        });
      }
    }

    yield* logWhenProvided("debug", "Markdown index scanned", {
      index: options.fileName,
      found: items.length,
      skipped,
      durationMs: Date.now() - scanStartedAt,
    });
    return items;
  });
}

export interface LoadCachedIndexOptions<T> {
  readonly cachePath: string;
  readonly scan: Effect.Effect<readonly T[], Error>;
}

/**
 * Load a JSON index from `cachePath`, falling back to `scan` and rewriting the cache.
 * Missing or corrupt cache files trigger a rescan. Cache rewrite failures are ignored.
 */
export function loadCachedIndex<T>(
  options: LoadCachedIndexOptions<T>,
): Effect.Effect<readonly T[], Error> {
  const cache = path.basename(options.cachePath);
  return Effect.tryPromise({
    try: () => fs.readFile(options.cachePath, "utf-8"),
    catch: toError,
  }).pipe(
    Effect.flatMap((content) =>
      Effect.try({ try: () => JSON.parse(content) as readonly T[], catch: toError }),
    ),
    Effect.tap((items) =>
      logWhenProvided("debug", "Index served from cache", { cache, entries: items.length }),
    ),
    Effect.catch((error) =>
      Effect.gen(function* () {
        const errorCode = errorLogFields(error).errorCode;
        yield* logWhenProvided("debug", "Index cache missed; rescanning", {
          cache,
          reason: errorCode === "ENOENT" ? "absent" : "unreadable_or_corrupt",
          ...errorLogFields(error),
        });
        const items = yield* options.scan;

        yield* Effect.tryPromise({
          try: () =>
            fs.mkdir(path.dirname(options.cachePath), {
              recursive: true,
              mode: stateDirectoryMode(),
            }),
          catch: toError,
        }).pipe(
          Effect.flatMap(() =>
            Effect.tryPromise({
              try: () =>
                fs.writeFile(options.cachePath, JSON.stringify(items, null, 2), {
                  mode: stateFileMode(),
                }),
              catch: toError,
            }),
          ),
          Effect.catch((writeError) =>
            logWhenProvided("warn", "Index cache could not be written", {
              cache,
              ...errorLogFields(writeError),
            }),
          ),
        );

        return items;
      }),
    ),
  );
}

/**
 * Merge items by `name` with override priority (later arguments win).
 */
export function mergeByName<T extends NamedIndexItem>(
  ...sources: readonly (readonly T[])[]
): readonly T[] {
  const map = new Map<string, T>();
  for (const items of sources) {
    for (const item of items) {
      map.set(item.name, item);
    }
  }
  return Array.from(map.values());
}
