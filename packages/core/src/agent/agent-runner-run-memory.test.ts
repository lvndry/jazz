import { NodeFileSystem } from "@effect/platform-node";
import { describe, expect, test } from "bun:test";
import { Effect } from "effect";
import type { LoggerService } from "@/core/interfaces/logger";
import {
  MemoryServiceTag,
  type MemoryEntryDocument,
  type MemoryService,
} from "@/core/interfaces/memory-service";
import { MAX_INLINE_SITUATIONAL_CHARS } from "@/core/memory/recall";
import { partialFake } from "@/core/test-support/fakes";
import { resolveRunMemory } from "./agent-runner";

const SILENT_LOGGER = partialFake<LoggerService>({
  debug: () => Effect.void,
  warn: () => Effect.void,
});

const EMPTY = { standing: [], situational: { kind: "inline", entries: [] }, recalled: [] };

function entry(topic: string | undefined, summary: string): MemoryEntryDocument {
  const directory = topic === undefined ? "always" : `when/${topic}`;
  return { path: `personal/${directory}/a.md`, scope: "personal", topic, summary, body: "" };
}

function resolveWith(
  entryDocuments: MemoryService["entryDocuments"] | undefined,
  text: string | undefined = "Draft an email to Priya",
  alreadyRecalled: ReadonlySet<string> = new Set(),
) {
  const effect = resolveRunMemory(SILENT_LOGGER, { text, alreadyRecalled }).pipe(
    Effect.provide(NodeFileSystem.layer),
  );
  return Effect.runPromise(
    entryDocuments === undefined
      ? effect
      : effect.pipe(
          Effect.provideService(MemoryServiceTag, partialFake<MemoryService>({ entryDocuments })),
        ),
  );
}

const SIGNATURE = entry("sending-email", "sign off with my name");
const LARGE_STORE = [
  entry(undefined, "be concise"),
  SIGNATURE,
  ...Array.from({ length: 200 }, (_, index) => entry(`hobby-${index}`, `filler rule ${index}`)),
];

describe("resolveRunMemory", () => {
  test("lists a small store whole and attaches nothing to the message", async () => {
    const result = await resolveWith(() =>
      Effect.succeed([entry(undefined, "be concise"), SIGNATURE]),
    );

    expect(result.standing).toEqual([{ scope: "personal", summary: "be concise" }]);
    expect(result.situational).toMatchObject({
      kind: "inline",
      entries: [{ topic: "sending-email", path: SIGNATURE.path }],
    });
    expect(result.recalled).toEqual([]);
  });

  test("indexes a large store and recalls the entries matching the message", async () => {
    const result = await resolveWith(() => Effect.succeed(LARGE_STORE));

    expect(JSON.stringify(LARGE_STORE).length).toBeGreaterThan(MAX_INLINE_SITUATIONAL_CHARS);
    expect(result.standing).toEqual([{ scope: "personal", summary: "be concise" }]);
    expect(result.situational.kind).toBe("search");
    expect(result.recalled.map(({ path }) => path)).toEqual([SIGNATURE.path]);
  });

  test("does not repeat an entry already in the conversation", async () => {
    const result = await resolveWith(
      () => Effect.succeed(LARGE_STORE),
      "Draft an email to Priya",
      new Set([
        "- [personal] (sending email) sign off with my name [personal/when/sending-email/a.md]",
      ]),
    );

    expect(result.recalled).toEqual([]);
  });

  test("runs without memory when there is no service or it cannot be read", async () => {
    expect(await resolveWith(undefined)).toEqual(EMPTY as never);
    expect(await resolveWith(() => Effect.fail(new Error("disk unavailable")))).toEqual(
      EMPTY as never,
    );
  });
});
