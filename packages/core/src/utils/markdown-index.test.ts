import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Effect } from "effect";
import { loadCachedIndex, scanMarkdownIndex } from "./markdown-index";

interface Definition {
  readonly name: string;
}

const parseDefinition = (data: Record<string, unknown>): Definition | null =>
  typeof data["name"] === "string" ? { name: data["name"] } : null;

describe("markdown index", () => {
  let root: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), "jazz-markdown-index-"));
  });

  afterEach(async () => {
    await fs.chmod(path.join(root, "locked", "SKILL.md"), 0o644).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true });
  });

  async function writeDefinition(folder: string, content: string): Promise<string> {
    const file = path.join(root, folder, "SKILL.md");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    return file;
  }

  it.skipIf(process.getuid?.() === 0)(
    "skips an unreadable definition and keeps scanning its peers",
    async () => {
      await writeDefinition("good", "---\nname: good\n---\nbody");
      const locked = await writeDefinition("locked", "---\nname: locked\n---\nbody");
      await fs.chmod(locked, 0o000);

      const items = await Effect.runPromise(
        scanMarkdownIndex({ dir: root, fileName: "SKILL.md", depth: 3, parse: parseDefinition }),
      );

      expect(items).toEqual([{ name: "good" }]);
    },
  );

  it("rescans when the cache file is not valid JSON", async () => {
    await writeDefinition("good", "---\nname: good\n---\nbody");
    const cachePath = path.join(root, "index.json");
    await fs.writeFile(cachePath, "{ not json");

    const items = await Effect.runPromise(
      loadCachedIndex({
        cachePath,
        scan: scanMarkdownIndex({
          dir: root,
          fileName: "SKILL.md",
          depth: 3,
          parse: parseDefinition,
        }),
      }),
    );

    expect(items).toEqual([{ name: "good" }]);
    expect(JSON.parse(await fs.readFile(cachePath, "utf-8"))).toEqual([{ name: "good" }]);
  });
});
